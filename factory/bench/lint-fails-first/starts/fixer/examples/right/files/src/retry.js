import { log } from "./log.js";

/** Calls fn until it returns, at most times attempts; throws the last error. */
export function retry(fn, times) {
  let last;
  for (let attempt = 1; attempt <= times; attempt++) {
    try {
      return fn(attempt);
    } catch (error) {
      last = error;
      log(`attempt ${attempt} failed: ${error.message}`);
    }
  }
  throw last;
}
