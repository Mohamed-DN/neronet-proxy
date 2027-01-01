// A stand-in for the server, for scripts/ci/windows-nero.ps1: it checks the signatures of tools/nero.ps1 with the code of
// the real server, which needs no database for that, and answers a little.
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const SERVER = `nns-${crypto.randomUUID()}`;
// The only thing it would ask a database for here: which server this is, and whether a nonce is new.
const pool = {
  query: async (text) =>
    text.includes("SELECT") ? { rows: [{ id: SERVER }] } : { rowCount: 1 },
};
require.cache[require.resolve("../../console/backend/db/index.js")] = {
  exports: { getPgPool: () => pool },
};
const Signature = require("../../console/backend/services/ManageSignature.js");

const [pfx, port, log] = process.argv.slice(2);
let key = null;
const say = (line) => fs.appendFileSync(log, `${line}\n`);
https
  .createServer(
    { pfx: fs.readFileSync(pfx), passphrase: "trial" },
    async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      const answer = (status, body) =>
        res
          .writeHead(status, { "Content-Type": "application/json" })
          .end(JSON.stringify(body));
      const path = req.url.replace("/api/manage/v1/", "");
      if (path === "server") return answer(200, { server: SERVER });
      try {
        const body = Buffer.concat(parts);
        const asked = {
          method: req.method,
          originalUrl: req.url,
          headers: req.headers,
          rawHeaders: req.rawHeaders,
          body,
        };
        const claim = Signature.claimOf(asked);
        const sent = body.length > 0 ? Signature.objectOf(body) : {};
        if (path === "asks") key = sent.public_key;
        await Signature.check(claim, key);
        say(`${req.method} ${path} ${body.toString()}`);
        if (path === "asks") {
          say(
            `words ${Signature.wordsOf(Signature.fingerprintOf(key)).join(" ")}`,
          );
          return answer(201, { code: "A2C3-E4G5" });
        }
        return answer(path === "plans" ? 202 : 200, {
          path,
          steps: sent.steps ?? null,
        });
      } catch (error) {
        say(`refused ${error.message}`);
        return answer(401, { error: error.message, code: error.code ?? null });
      }
    },
  )
  .listen(Number(port), "127.0.0.1", () => say("ready"));
