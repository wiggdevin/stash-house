// Let the test worker reach its event loop after every test. Vitest does not between synchronous tests, so a file of
// them that runs past a minute on a slow machine missed the worker's call to report progress ("Timeout calling
// onTaskUpdate") and failed the run with every test passing. One test must still finish within the minute.
import { afterEach } from "vitest";

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));
