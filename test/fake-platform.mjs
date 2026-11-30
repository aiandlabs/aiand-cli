// Test-only preload: make a CLI subprocess report the requested platform.
if (process.env.AIAND_TEST_PLATFORM !== undefined) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    ...descriptor,
    value: process.env.AIAND_TEST_PLATFORM,
  });
  delete process.env.AIAND_TEST_PLATFORM;
}
