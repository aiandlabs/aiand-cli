// The update notice stays away from package installs and from machines whose
// managed policy turns self-update off.
import assert from "node:assert/strict";
import test from "node:test";
import { updateNoticeAllowed } from "../dist/housekeeping/package-install.js";

const noPackage = () => undefined;
const policy = (settings) => async () => ({ settings, sources: {} });

test("the update notice is allowed with no package and no policy", async () => {
  assert.equal(await updateNoticeAllowed({ installedBy: noPackage, readPolicy: policy({}) }), true);
  assert.equal(
    await updateNoticeAllowed({ installedBy: noPackage, readPolicy: policy({ selfUpdate: true }) }),
    true,
  );
});

test("a package install never shows the update notice, and reads no policy for it", async () => {
  for (const kind of ["msi", "msix", "pkg"]) {
    const allowed = await updateNoticeAllowed({
      installedBy: () => kind,
      readPolicy: async () => assert.fail("policy read for a package install"),
    });
    assert.equal(allowed, false, kind);
  }
});

test("selfUpdate false in managed policy turns the update notice off", async () => {
  assert.equal(
    await updateNoticeAllowed({
      installedBy: noPackage,
      readPolicy: policy({ selfUpdate: false }),
    }),
    false,
  );
});

test("an unreadable policy turns the update notice off rather than failing the command", async () => {
  const allowed = await updateNoticeAllowed({
    installedBy: noPackage,
    readPolicy: async () => {
      throw new Error("Managed policy could not be read");
    },
  });
  assert.equal(allowed, false);
});

test("by default it reads the real marker and policy locations without throwing", async () => {
  assert.equal(typeof (await updateNoticeAllowed()), "boolean");
});
