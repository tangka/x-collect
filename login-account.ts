import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import puppeteer from "puppeteer-core";
import { validateXCookies, readExplicitXCookies } from "./x-cookie-session";

function options(argv: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!["--account", "--handle", "--directory"].includes(key) || !value || values.has(key)) {
      throw new Error("用法: login-account --account a|b|c|d --handle 用户名 --directory 私有绝对目录");
    }
    values.set(key, value);
  }
  const account = values.get("--account") || "";
  const handle = (values.get("--handle") || "").replace(/^@/, "").toLowerCase();
  const directory = values.get("--directory") || "";
  if (!/^[abcd]$/.test(account) || !/^[a-z0-9_]{1,15}$/.test(handle)
    || !path.isAbsolute(directory) || [path.parse(directory).root, os.homedir(), process.cwd()].includes(path.resolve(directory))) {
    throw new Error("请指定账号 a/b/c/d、正确的 @用户名，以及专门保存登录状态的私有绝对目录");
  }
  return { account, handle, directory: path.resolve(directory) };
}

function privateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700
    || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("登录目录必须为当前用户拥有的 0700 普通目录，不接受符号链接");
  }
}

function savePrivate(file: string, data: unknown): void {
  const temp = fs.mkdtempSync(path.join(path.dirname(file), ".login-save-"));
  const entry = path.join(temp, "value.json");
  try {
    fs.writeFileSync(entry, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(entry, file);
  } finally {
    if (fs.existsSync(entry)) fs.unlinkSync(entry);
    fs.rmdirSync(temp);
  }
}

export async function loginAccount(argv = process.argv.slice(2)): Promise<void> {
  const { account, handle, directory } = options(argv);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("请在本机交互式终端运行账号登录命令");
  privateDirectory(directory);
  const accountDirectory = path.join(directory, account);
  privateDirectory(accountDirectory);
  const profileDirectory = path.join(accountDirectory, "profile");
  privateDirectory(profileDirectory);

  console.log(`账号 ${account.toUpperCase()}：请在专用 Chrome 窗口中手动登录 @${handle}。`);
  console.log("密码和验证码仅在 X 页面输入；不要粘贴到终端或聊天。关闭工具即停止本次登录。");
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    userDataDir: profileDirectory, headless: false, defaultViewport: null,
  });
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const page = (await browser.pages())[0] || await browser.newPage();
    await page.goto("https://x.com/i/flow/login", { waitUntil: "domcontentloaded", timeout: 60_000 });
    await terminal.question("登录完成并进入 X 后，回到此窗口按 Enter 核对并保存：");
    await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForSelector('a[data-testid="AppTabBar_Profile_Link"]', { timeout: 30_000 });
    const href = await page.$eval('a[data-testid="AppTabBar_Profile_Link"]', a => a.getAttribute("href"));
    const profile = new URL(href || "", "https://x.com");
    const actual = /^\/([a-z0-9_]{1,15})\/?$/i.exec(profile.pathname)?.[1].toLowerCase();
    if (profile.origin !== "https://x.com" || actual !== handle) {
      throw new Error("当前登录账号与指定 @用户名不符；没有导出登录状态");
    }
    const cookies = validateXCookies((await browser.defaultBrowserContext().cookies())
      .filter(c => ["x.com", ".x.com", "twitter.com", ".twitter.com"].includes(c.domain)));
    const cookiesFile = path.join(accountDirectory, "cookies.json");
    savePrivate(cookiesFile, cookies);
    readExplicitXCookies(cookiesFile);
    savePrivate(path.join(accountDirectory, "account.json"), {
      account, handle, verifiedAt: new Date().toISOString(), cookiesFile,
    });
    console.log(`已保存账号 ${account.toUpperCase()} / @${handle} 的独立登录状态。尚未启动采集。`);
  } finally {
    terminal.close();
    await browser.close();
  }
}

if (/login-account[/\\]index\.js$/.test(process.argv[1] || "")) {
  loginAccount().catch(error => {
    // Puppeteer exceptions may contain URLs; no browser/session payload is printed.
    console.error(error instanceof Error && /^(请|用法|登录目录|当前登录|独立 X|无法使用指定 X)/.test(error.message)
      ? error.message : "账号登录未完成，未启动采集；请检查专用 Chrome 窗口后重试");
    process.exitCode = 1;
  });
}
