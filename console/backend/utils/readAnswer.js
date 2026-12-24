/** The body of an answer from outside as text, or an error once it is longer than `limit` bytes. */
async function readAnswer(res, limit) {
  const parts = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    size += part.length;
    if (size > limit) throw new Error('its answer is too long');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

module.exports = { readAnswer };
