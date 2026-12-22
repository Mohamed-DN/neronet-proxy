/** Runs a transaction again when PostgreSQL chose it as the victim of a deadlock. `work` must be the whole transaction. */
const DEADLOCK_RETRIES = 3;
async function retryDeadlock(work) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      const retryable = err && (err.code === '40P01' || err.code === '40001');
      if (!retryable || attempt >= DEADLOCK_RETRIES) throw err;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1) + Math.floor(Math.random() * 25)));
    }
  }
}

module.exports = { retryDeadlock };
