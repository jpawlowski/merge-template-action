// What the runner of GitHub, Gitea or Forgejo Actions offers an action: inputs, workflow commands, outputs and the
// job summary. Written out here so that the action ships without dependencies.

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

export function createRunner(env, write = (line) => process.stdout.write(`${line}\n`)) {
  // Line breaks and "%" are escaped, so that text from an API answer cannot end a command and start another.
  const escapeData = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const command = (name, message) => write(`::${name} title=Merge Template Updates::${escapeData(message)}`);
  const append = (file, text) => file && appendFileSync(file, text);

  return {
    env,
    input(name, fallback = "") {
      const value = env[`INPUT_${name.toUpperCase()}`];
      return value === undefined ? fallback : value.trim();
    },
    info: (message) => write(String(message).replaceAll("::", ": :")),
    notice: (message) => command("notice", message),
    warning: (message) => command("warning", message),
    error: (message) => command("error", message),
    group: (title) => write(`::group::${escapeData(title)}`),
    endGroup: () => write("::endgroup::"),
    output(name, value) {
      const delimiter = `EOF-${randomUUID()}`;
      append(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
    },
    summary: (markdown) => append(env.GITHUB_STEP_SUMMARY, `${markdown}\n`),
  };
}
