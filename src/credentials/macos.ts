import { CalendarError } from "../calendar/types.ts";
import { decode, encode, saveFailed, type CredentialStore, type Run } from "./store.ts";

const SECURITY = "/usr/bin/security";
const NOT_FOUND = 44;

export function macosStore(service: string, run: Run): CredentialStore {
  const load = async () => {
    const { code, stdout } = await run(SECURITY, ["find-generic-password", "-s", service, "-a", service, "-w"], "");
    return code === 0 ? decode(stdout) : null;
  };
  return {
    load,
    async save(credentials) {
      const hex = Buffer.from(encode(credentials)).toString("hex");
      await run(SECURITY, ["-i"], `add-generic-password -U -s ${service} -a ${service} -X ${hex}\n`);
      // "security -i" reports success even when a command inside it fails, so read the value back.
      if (JSON.stringify(await load()) !== JSON.stringify(credentials)) throw saveFailed();
    },
    async clear() {
      const { code } = await run(SECURITY, ["delete-generic-password", "-s", service, "-a", service], "");
      if (code !== 0 && code !== NOT_FOUND) throw new CalendarError("INVALID", "The saved password was not deleted. Remove \"apple-calendar-claude\" in Keychain Access");
    },
  };
}
