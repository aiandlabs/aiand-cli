// Test-only preload: make a CLI subprocess report the requested platform.
if (process.env.AIAND_TEST_PLATFORM !== undefined) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    ...descriptor,
    value: process.env.AIAND_TEST_PLATFORM,
  });
  delete process.env.AIAND_TEST_PLATFORM;
}

// Agent policy integration tests need Windows registry reads without making
// the host's fake POSIX agent binaries go through Windows spawn resolution.
// With this opt-in, only readManagedPolicy's own platform lookup is replaced.
if (process.env.AIAND_TEST_POLICY_PLATFORM !== undefined) {
  const policyPlatform = process.env.AIAND_TEST_POLICY_PLATFORM;
  const hostPlatform = process.platform;
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    configurable: descriptor?.configurable ?? true,
    enumerable: descriptor?.enumerable ?? true,
    get() {
      const stack = new Error().stack ?? "";
      return stack.includes("readManagedPolicy") && stack.includes("policy.js")
        ? policyPlatform
        : hostPlatform;
    },
  });
  delete process.env.AIAND_TEST_POLICY_PLATFORM;
}
