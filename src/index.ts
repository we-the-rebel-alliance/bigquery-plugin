// The server entry: one `register` call wires every method through the contract's doors (contract §9), the accounts
// module registers one integration per alias, and this plugin registers its own skills (the contract's register does
// not). No door code, no tool registration, no permission rule is written here.
import { Plugin } from "@opencode/plugin";
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register";
import { registerPluginAccounts } from "./accounts.js";
import { grantWiring } from "./action-grant.js";
import { type AuthContext, attachAuthHost, authHost, createAuthPort, revokeAliasAuth } from "./auth/index.js";
import { stateDirOf } from "./auth/keys.js";
import { createHandlers } from "./handlers/index.js";
import { manifest, packageFile, version } from "./manifest.js";
import { loadOptions } from "./options.js";
import { createProvider } from "./provider/index.js";
import { registerSkills } from "./skills.js";

export default Plugin.define({
  id: manifest.plugin.name,
  async setup(context) {
    // A host that lacks a required API is refused before anything is registered, so it leaves no half-wired plugin behind.
    assertHost(context, manifest);
    const options = loadOptions(context.options);
    const stateDir = stateDirOf();
    const detach = attachAuthHost(options, authHost(context as unknown as AuthContext), stateDir);
    const disposers: (() => void | Promise<void>)[] = [detach];
    try {
      const auth = createAuthPort({ options, fetch: globalThis.fetch, stateDir });
      // The accounts' problems are recorded before `register`, never after it: status reads them from the handler's own
      // closure, not from state the registration wrote.
      const registered = await registerPluginAccounts({ context: context as never, options, fetch: globalThis.fetch, stateDir });
      const accountProblems = [...registered.problems];
      const ports = createProvider({ options, auth, fetch: globalThis.fetch, stateDir });
      const handlers = createHandlers({
        manifest,
        ports,
        options,
        version,
        hostVersion: context.app.version,
        accountProblems,
        revokeAccount: (alias) => revokeAliasAuth(context as unknown as AuthContext, options, stateDir, alias),
      });
      const grant = grantWiring(context, packageFile.name, stateDir);
      const registration = await register(context, manifest, handlers, {
        ...(grant === undefined ? {} : { grant }),
        telemetry: { version },
      });
      disposers.push(() => registration.dispose());
      // The contract's register wires the doors, not the skills: a package's `skills/*/SKILL.md` is its own to register.
      const skills = await registerSkills(context);
      disposers.push(() => skills.dispose());
      return async () => {
        for (const dispose of disposers.reverse()) await dispose();
      };
    } catch (error) {
      for (const dispose of disposers.reverse()) await Promise.resolve(dispose()).catch(() => undefined);
      throw error;
    }
  },
});
