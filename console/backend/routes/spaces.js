/**
 * File spaces on request (ADR 0071): people ask, administrators answer, and the program beside a file server fetches
 * what it has to do.
 */
const express = require('express');
const router = express.Router();
const FileSpaces = require('../services/FileSpaces');
const { authenticateToken } = require('../middleware/auth');
const { isValidStorage } = require('../middleware/contractValidator');
const { resolveUserOrg, administers, requireAdministrator, requireOrgRole } = require('../middleware/rbac');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { parseDeviceName } = require('../utils/deviceName');
const { logAuditEvent } = require('../utils/audit');
const { sightOf } = require('../services/HiddenGroups');

const MAX_GIB = 1048576;
const MAX_REPORTED = 1024;

const bad = (message, code = 'invalid_request') => Object.assign(new Error(message), { status: 400, code });
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const orgOf = (req) => req.user.organization_id || 'org-default';
const actorOf = (req) => ({
  actorId: req.user.id,
  sight: sightOf(req.user)
});

const route = (handler) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};

function whole(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw bad(`${field} must be a whole number from ${min} to ${max}`, `invalid_${field}`);
  }
  return value;
}

const sizeOf = (value) => whole(value, 'size_gib', 1, MAX_GIB);

/**
 * What NeroFS refuses as names of the machine (RESERVED in its spaces.rs), so that nobody waits for a yes that comes to
 * nothing. The file server has the last word: it may refuse others.
 */
const RESERVED = new Set(
  (
    'admin administrator adm apt avahi backup bin closed daemon dbus everyone files games global gnats guest homes ipc irc kvm ' +
    'list lp mail man messagebus nerofs nerofs-spaces neronet nerosmb nerosmb-spaces nerosmb-users netlogon news nobody nogroup ' +
    'operator postgres print printers profiles proxy public root samba shadow shutdown sshd staff streams sudo sync sys sysvol ' +
    'tty users uucp video wheel www-data'
  ).split(' ')
);

/** As NeroFS takes them. */
function spaceName(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/.test(value) || value.endsWith('-deleted')) {
    throw bad('name must be 2 to 20 of a-z, 0-9 and -, beginning with a letter', 'invalid_name');
  }
  return value;
}

function reasonOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > 300 || /\p{Cc}/u.test(value)) {
    throw bad('reason must be at most 300 characters on one line');
  }
  return value.trim();
}

const PROVIDER = {
  name(value) {
    const name = parseDeviceName(value);
    if (!name) throw bad('name must be 1 to 64 visible characters, with a letter or a digit', 'invalid_name');
    return name;
  },
  host(value) {
    const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
    if (typeof value !== 'string' || value.length > 253 || !new RegExp(`^${label}(\\.${label})*$`).test(value)) {
      throw bad('host must be the name or address that people type, in small letters', 'invalid_host');
    }
    return value;
  },
  max_gib: (value) => whole(value, 'max_gib', 1, MAX_GIB),
  everyone_may_ask(value) {
    if (typeof value !== 'boolean') throw bad('everyone_may_ask must be true or false');
    return value;
  },
  service_id(value) {
    if (value !== null && (typeof value !== 'string' || !value || value.length > 64)) throw bad('no such service');
    return value;
  }
};

const audit = (req, eventType, target, message, metadata = {}) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: target,
    targetType: 'space',
    message,
    ipAddress: req.ip,
    metadata
  });

// --- The program beside the file server: a token of its own, and nothing but its own orders -----

const asProvider = (handler) =>
  route(async (req, res) => {
    const token = /^Bearer (\S+)$/.exec(req.get('authorization') || '')?.[1];
    const provider = await FileSpaces.providerOf(token);
    if (!provider) return res.status(401).json({ error: 'unknown token', code: 'unknown_token' });
    await handler(req, res, provider);
  });

router.get(
  '/provider/orders',
  asProvider(async (req, res, provider) => res.json({ orders: await FileSpaces.ordersFor(provider) }))
);

router.post(
  '/provider/orders/:id',
  asProvider(async (req, res, provider) => {
    const { done, number, refusal, password } = bodyOf(req);
    if (typeof done !== 'boolean') throw bad('done must be true or false');
    if (number !== undefined) whole(number, 'number', 1, 2 ** 32 - 2);
    if (!done && (typeof refusal !== 'string' || !FileSpaces.CODE.test(refusal))) throw bad('refusal must be a code');
    await FileSpaces.answer(provider, req.params.id, { done, number, refusal, password });
    res.status(204).end();
  })
);

router.put(
  '/provider/spaces',
  asProvider(async (req, res, provider) => {
    const { spaces } = bodyOf(req);
    if (!Array.isArray(spaces) || spaces.length > MAX_REPORTED) throw bad('spaces must be a list');
    await FileSpaces.report(
      provider,
      spaces.map((s) => {
        if (!s || typeof s !== 'object' || typeof s.open !== 'boolean') throw bad('open must be true or false');
        return {
          number: whole(s.number, 'number', 1, 2 ** 32 - 2),
          name: spaceName(s.name),
          open: s.open,
          used_bytes: whole(s.used_bytes, 'used_bytes', 0, Number.MAX_SAFE_INTEGER),
          size_gib: s.size_gib === undefined ? null : sizeOf(s.size_gib)
        };
      })
    );
    res.status(204).end();
  })
);

// What NeroFS says is wrong with it, for a file server without a NeroNet node (ADR 0080). The whole state each time.
router.put(
  '/provider/storage',
  asProvider(async (req, res, provider) => {
    const { spaces, storage } = bodyOf(req);
    if (typeof spaces !== 'boolean') throw bad('spaces must be true or false');
    if (!isValidStorage(storage)) throw bad('storage is not a list of storage servers');
    if (!(await FileSpaces.storage(provider, { givesSpaces: spaces, reports: storage }))) {
      return res.status(401).json({ error: 'unknown token', code: 'unknown_token' });
    }
    res.status(204).end();
  })
);

// --- People ------------------------------------------------------------------------------------

router.use(authenticateToken);
router.use(resolveUserOrg);

router.get(
  '/mine',
  route(async (req, res) => res.json(await FileSpaces.mine(orgOf(req), req.user.id, administers(req.user))))
);

router.post(
  '/',
  route(async (req, res) => {
    const body = bodyOf(req);
    if (typeof body.provider_id !== 'string' || !body.provider_id) throw bad('provider_id is required');
    if (RESERVED.has(body.name)) throw bad('this name means something else on a file server', 'invalid_name');
    const wanted = { name: spaceName(body.name), sizeGib: sizeOf(body.size_gib), reason: reasonOf(body.reason) };
    const { space } = await FileSpaces.ask(orgOf(req), body.provider_id, {
      ...wanted,
      userId: req.user.id,
      isAdministrator: administers(req.user)
    });
    await audit(req, 'SPACE_ASKED', space.id, `${req.user.username} asked for the space ${space.name}`, {
      size_gib: space.size_gib,
      at_once: space.status === 'making'
    });
    res.status(201).json({ id: space.id, status: space.status });
  })
);

const whoAsks = (req) => ({ userId: req.user.id, isAdministrator: administers(req.user) });

router.delete(
  '/:id/request',
  route(async (req, res) => {
    const space = await FileSpaces.takeBack(orgOf(req), req.params.id, whoAsks(req));
    if (space.leftThere) {
      // The last trace of a space whose files may still be on the file server.
      const open = space.stuck ? 'may still be open there' : 'was not known there any more';
      const message = `The space ${space.name} (${space.number}) on ${space.provider_name} was put away; it ${open}`;
      await audit(req, 'SPACE_PUT_AWAY', space.id, message, {
        number: Number(space.number),
        file_server: space.provider_name,
        person: space.username,
        may_be_open: space.stuck
      });
    } else {
      await audit(req, 'SPACE_REQUEST_WITHDRAWN', space.id, `The request for the space ${space.name} was put away`, {
        before: space.status
      });
    }
    res.status(204).end();
  })
);

// For the person of the space only, whoever else asks: an administrator too gets a 404.
router.post(
  '/:id/password',
  requireOwnPassword({
    field: 'current_password',
    eventType: 'SPACE_PASSWORD_REJECTED',
    what: 'Password of a space not shown',
    freshSignIn: true
  }),
  route(async (req, res) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    await audit(req, 'SPACE_PASSWORD_ASKED', req.params.id, `${req.user.username} asked for the password of a space`);
    const { space, password } = await FileSpaces.firstPassword(orgOf(req), req.params.id, req.user.id, {
      signal: gone.signal
    });
    await audit(req, 'SPACE_PASSWORD_SHOWN', space.id, `${req.user.username} got the password of ${space.name}`);
    res.json({ name: space.name, password });
  })
);

for (const [method, wanted] of [
  ['post', true],
  ['delete', false]
]) {
  router[method](
    '/:id/new-password',
    route(async (req, res) => {
      const space = await FileSpaces.newPassword(orgOf(req), req.params.id, wanted, whoAsks(req));
      if (space) {
        const says = wanted ? 'asked for a new password' : 'no longer waits for a new password';
        const about = `${wanted ? req.user.username : 'Somebody'} ${says} of the space ${space.name}`;
        await audit(req, wanted ? 'SPACE_NEW_PASSWORD_ASKED' : 'SPACE_NEW_PASSWORD_SETTLED', space.id, about);
      }
      res.status(204).end();
    })
  );
}

router.post(
  '/:id/close',
  route(async (req, res) => {
    const space = await FileSpaces.close(orgOf(req), req.params.id, {
      actorId: req.user.id,
      userId: administers(req.user) ? undefined : req.user.id
    });
    await audit(req, 'SPACE_CLOSED', space.id, `The space ${space.name} is closed`);
    res.status(204).end();
  })
);

// --- Whoever runs the network --------------------------------------------------------------------

router.get(
  '/',
  requireOrgRole('owner', 'admin', 'network_admin', 'auditor'),
  route(async (req, res) => res.json({ providers: await FileSpaces.list(orgOf(req), actorOf(req)) }))
);

router.post(
  '/:id/decision',
  requireAdministrator,
  route(async (req, res) => {
    const { approve, size_gib: size } = bodyOf(req);
    if (typeof approve !== 'boolean') throw bad('approve must be true or false');
    const sizeGib = size === undefined ? undefined : sizeOf(size);
    const space = await FileSpaces.decide(orgOf(req), req.params.id, { approve, sizeGib }, req.user.id);
    await audit(
      req,
      approve ? 'SPACE_APPROVED' : 'SPACE_DENIED',
      space.id,
      `The space ${space.name} was ${approve ? 'approved' : 'denied'}`,
      { user_id: space.user_id, size_gib: space.size_gib }
    );
    res.status(204).end();
  })
);

router.put(
  '/:id/size',
  requireAdministrator,
  route(async (req, res) => {
    const size = sizeOf(bodyOf(req).size_gib);
    const space = await FileSpaces.resize(orgOf(req), req.params.id, size, req.user.id);
    await audit(req, 'SPACE_RESIZED', space.id, `The space ${space.name} gets another limit`, {
      before: space.size_gib,
      after: size
    });
    res.status(204).end();
  })
);

const confirm = {
  field: 'current_password',
  eventType: 'SPACE_SERVER_REJECTED',
  what: 'File server not connected or changed',
  freshSignIn: true
};
const confirmed = requireOwnPassword(confirm);
// Where people are sent with the password of their files, what they are let into, and everybody who may ask.
const confirmedPlace = requireOwnPassword({
  ...confirm,
  when: (req) => {
    const { host, service_id: service, everyone_may_ask: everyone } = bodyOf(req);
    return host !== undefined || service !== undefined || everyone === true;
  }
});

const fieldsOf = (body, fields) => Object.fromEntries(fields.map((f) => [f, PROVIDER[f](body[f])]));

router.post(
  '/providers',
  requireAdministrator,
  confirmed,
  route(async (req, res) => {
    const fields = fieldsOf({ everyone_may_ask: false, service_id: null, ...bodyOf(req) }, Object.keys(PROVIDER));
    const { provider, token } = await FileSpaces.addProvider(orgOf(req), fields, actorOf(req));
    await audit(req, 'SPACE_SERVER_ADDED', provider.id, `The file server ${provider.name} may fetch orders`, fields);
    res.status(201).json({ id: provider.id, token });
  })
);

router.patch(
  '/providers/:id',
  requireAdministrator,
  confirmedPlace,
  route(async (req, res) => {
    const body = bodyOf(req);
    const wanted = Object.keys(PROVIDER).filter((f) => body[f] !== undefined);
    if (wanted.length === 0) throw bad('nothing to change');
    const fields = fieldsOf(body, wanted);
    const { before, after } = await FileSpaces.changeProvider(orgOf(req), req.params.id, fields, actorOf(req));
    await audit(req, 'SPACE_SERVER_CHANGED', after.id, `The file server ${after.name} was changed`, {
      before: Object.fromEntries(wanted.map((f) => [f, before[f]])),
      after: fields
    });
    res.status(204).end();
  })
);

router.post(
  '/providers/:id/token',
  requireAdministrator,
  confirmed,
  route(async (req, res) => {
    const { provider, token } = await FileSpaces.replaceToken(orgOf(req), req.params.id);
    await audit(req, 'SPACE_SERVER_TOKEN', provider.id, `The file server ${provider.name} got a new token`);
    res.json({ token });
  })
);

router.delete(
  '/providers/:id',
  requireAdministrator,
  route(async (req, res) => {
    const provider = await FileSpaces.removeProvider(orgOf(req), req.params.id);
    await audit(req, 'SPACE_SERVER_REMOVED', provider.id, `The file server ${provider.name} was removed`);
    res.status(204).end();
  })
);

router.put(
  '/providers/:id/people/:userId',
  requireAdministrator,
  route(async (req, res) => {
    const body = bodyOf(req);
    const right = {
      free_spaces: whole(body.free_spaces ?? 0, 'free_spaces', 0, 1000),
      free_gib: whole(body.free_gib ?? 0, 'free_gib', 0, MAX_GIB)
    };
    const provider = await FileSpaces.setRight(orgOf(req), req.params.id, req.params.userId, right);
    await audit(req, 'SPACE_RIGHT_GIVEN', provider.id, `Somebody may ask ${provider.name} for spaces`, {
      user_id: req.params.userId,
      ...right
    });
    res.status(204).end();
  })
);

router.delete(
  '/providers/:id/people/:userId',
  requireAdministrator,
  route(async (req, res) => {
    const provider = await FileSpaces.setRight(orgOf(req), req.params.id, req.params.userId, null);
    await audit(req, 'SPACE_RIGHT_TAKEN', provider.id, `Somebody may no longer ask ${provider.name} for spaces`, {
      user_id: req.params.userId
    });
    res.status(204).end();
  })
);

module.exports = router;
