/** The storage servers of the network and what is wrong with them (ADR 0059), for the people who run it. */
const express = require('express');
const router = express.Router();
const AlertService = require('../services/AlertService');
const ServerDisk = require('../services/ServerDisk');
const ServerStops = require('../services/ServerStops');
const ServerWatch = require('../services/ServerWatch');
const StorageAlerts = require('../services/StorageAlerts');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireOrgRole } = require('../middleware/rbac');
const { sightOf } = require('../services/HiddenGroups');

router.use(authenticateToken);
router.use(resolveUserOrg);

router.get('/', requireOrgRole('owner', 'admin', 'network_admin', 'auditor'), async (req, res, next) => {
  try {
    const sight = sightOf(req.user);
    res.json({
      ...(await StorageAlerts.list(req.user.organization_id || 'org-default', { sight })),
      ...(req.user.role === 'super-admin' && {
        server_disk: await ServerDisk.trouble(),
        server_stop: await ServerStops.last(),
        server_watch: await ServerWatch.brief(),
        erases_at: await AlertService.erasesSoonAt()
      })
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
