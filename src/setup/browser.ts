/**
 * Best-effort: open a URL in the default browser.
 */
import { spawn } from "node:child_process";

const opener = (url: string): { bin: string; args: string[] } =>
  process.platform === "win32"
    ? { bin: "cmd", args: ["/c", "start", "", url] }
    : process.platform === "darwin"
      ? { bin: "open", args: [url] }
      : { bin: "xdg-open", args: [url] };

export function openBrowser(url: string, cmd = opener(url)): void {
  const child = spawn(cmd.bin, cmd.args, {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  const failed = (): void =>
    console.log(`  Could not open a browser: visit ${url} yourself.\n`);
  // A missing opener (e.g. a server without xdg-open) is reported through
  // this event, not thrown, and would crash the process if unhandled.
  child.on("error", failed);
  // An opener that finds no browser or no screen just says so and exits
  child.on("exit", (code) => {
    if (code) failed();
  });
  child.unref();
}
