const MIN_LENGTH = 8;
// bcrypt reads no further: two long passwords that begin alike would be the same password.
const MAX_BYTES = 72;

/** What is wrong with a password somebody chooses now, or null. Passwords set before are not judged. */
function passwordProblem(password, { minLength = MIN_LENGTH } = {}) {
  if (typeof password !== 'string' || [...password].length < minLength) {
    return `A password needs at least ${minLength} characters`;
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_BYTES) {
    return `A password can be at most ${MAX_BYTES} bytes long`;
  }
  return null;
}

module.exports = { passwordProblem, MIN_LENGTH, MAX_BYTES };
