/** When an access ends, as the nodes are told. They hold to it when this server does not answer. */

/** What a node says that leaves out an access from its end on. An older one passes over the field and would go on letting in. */
const CAPABILITY = 'rule-end-v1';

/** RFC 3339 in whole seconds, rounded down: a node never lets in longer than this server does. */
const endOf = (at) => `${new Date(Math.floor(new Date(at).getTime() / 1000) * 1000).toISOString().slice(0, 19)}Z`;

/** For somebody with several ways in, each with its end or null: the last one, and null when a way has none. */
const lastEnd = (ends) => (ends.includes(null) ? null : endOf(Math.max(...ends)));

module.exports = { CAPABILITY, endOf, lastEnd };
