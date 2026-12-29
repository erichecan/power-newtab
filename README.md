# Tab Out

![Open tabs grouped into a clean new-tab dashboard](assets/readme/tab-out-hero.svg)

> Keep tabs on your tabs.

Tab Out is a Chrome extension that turns the new-tab page into a dashboard of open tabs grouped by domain. It can separate familiar homepages into their own group and close tabs with a small animation.

## Install locally

1. Install the project dependencies and run its build command.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Choose **Load unpacked** and select the built extension directory.

Tab Out runs in the browser without a server, account, or external API. See `package.json` for the current build commands.

## 工程方法

我做复杂系统坚持架构先行：先定边界与契约，再用类型检查、单元测试和 CI 持续验证规则；每一步都可检查，最后由人审阅实际结果。
