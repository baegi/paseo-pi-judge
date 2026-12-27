/** Shared assertion harness for the offline suites: one `check` + `finish`
 *  instead of copy-pasted `failures` boilerplate in every test file. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(pred, timeoutMs = 5000) {
  const start = Date.now();
  while (start + timeoutMs > Date.now()) {
    if (pred()) return true;
    await sleep(25);
  }
  return pred();
}

export function createHarness() {
  let failures = 0;
  function check(name, cond, detail = "") {
    if (cond) console.log(`  ok  ${name}`);
    else {
      failures++;
      console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
    }
  }
  /** Print the verdict and exit: 0 on all-pass, 1 otherwise. */
  function finish(label = "ALL PASS") {
    console.log(failures === 0 ? `\n${label}` : `\n${failures} FAILURE(S)`);
    process.exit(failures === 0 ? 0 : 1);
  }
  return {
    check,
    finish,
    get failures() {
      return failures;
    },
  };
}
