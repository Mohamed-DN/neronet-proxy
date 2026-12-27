'use strict';

/**
 * How the products are called where people read it. The name on the left is the one that the code, the addresses, the
 * settings and the signatures keep for good; the one on the right is what is shown. The pages have the same list in
 * console/frontend/src/products.json (tests/products.test.js compares the two).
 */
const PRODUCTS = require('./products.json');

/** A text for people, with the products by the names that are shown. Headers such as X-NeroNet-… are not for people. */
const shown = (text) => text.replace(/(?<![\w-])Nero(?:Net|ID|FS|Drop)(?![\w-])/g, (name) => PRODUCTS[name]);

module.exports = { PRODUCTS, shown };
