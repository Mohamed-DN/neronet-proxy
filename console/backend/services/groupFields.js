/** What a group and its members may say, for whoever asks: a page of the console or a program with a key (ADR 0108). */
const AccessGroups = require('./AccessGroups');
const { parseDeviceName } = require('../utils/deviceName');

const bad = (message, code = 'invalid_request') => Object.assign(new Error(message), { status: 400, code });

function fieldsOf(body) {
  const out = {};
  if (body.name !== undefined) {
    out.name = parseDeviceName(body.name);
    if (!out.name) throw bad('name must be 1 to 64 visible characters, with a letter or a digit', 'invalid_name');
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 300 || /\p{Cc}/u.test(body.description)) {
      throw bad('description must be at most 300 characters on one line');
    }
    out.description = body.description.trim();
  }
  return out;
}

const idOf = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.includes('\0');

/** Each member is one person or one device. */
function membersOf(value) {
  if (!Array.isArray(value) || value.length > AccessGroups.MAX_MEMBERS) {
    throw bad(`members must be a list of at most ${AccessGroups.MAX_MEMBERS}`);
  }
  return value.map((member) => {
    const { user_id: userId, node_id: nodeId } = member && typeof member === 'object' ? member : {};
    if (idOf(userId) && nodeId === undefined) return { user_id: userId };
    if (idOf(nodeId) && userId === undefined) return { node_id: nodeId };
    throw bad('a member is one user_id or one node_id');
  });
}

module.exports = { bad, fieldsOf, idOf, membersOf };
