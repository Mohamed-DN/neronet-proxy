/** The Worker as it is, with a clock that the test sets and an alarm that it rings. */
import worker, { Judge as Real } from '../src/worker.js';

let clock = 0;
let written = 0;

export class Judge extends Real {
  constructor(ctx, env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    this.sql = {
      exec(...query) {
        const cursor = sql.exec(...query);
        written += cursor.rowsWritten;
        return cursor;
      }
    };
  }

  now() {
    return clock || super.now();
  }

  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/test/clock') clock = Number(searchParams.get('at'));
    else if (pathname === '/test/ring') await this.alarm();
    else if (pathname === '/test/alarm') return Response.json(await this.ctx.storage.getAlarm());
    else if (pathname === '/test/state') return Response.json(this.read(1));
    else if (pathname === '/test/rows') return Response.json(written);
    else return super.fetch(request);
    return new Response();
  }
}

export default {
  fetch(request, env) {
    if (!new URL(request.url).pathname.startsWith('/test/')) return worker.fetch(request, env);
    return env.JUDGE.get(env.JUDGE.idFromName('judge')).fetch(request);
  }
};
