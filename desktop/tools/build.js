'use strict';

/*
 * SYSU LMS Auto 打包脚本：Node 22 官方 SEA（Single Executable Application）→ 单文件 exe
 *
 * 1. 读取根目录 sysu-lms-auto-next.user.js、src/dashboard.html、版本号与默认配置
 * 2. 生成 src/generated.js（内嵌脚本、控制台 HTML、默认配置、来源白名单）
 * 3. esbuild 打包 src/bootstrap.js → build/app.cjs（单 CommonJS 文件）
 * 4. node --experimental-sea-config 生成 build/sea.blob
 * 5. 复制 node.exe → desktop/release/SYSU-LMS-Auto.exe
 * 6. rcedit 写图标和版本信息（没有图标时跳过）；postject 注入 SEA blob
 * 7. 把 PE subsystem 改为 GUI(2)，双击不显示黑色控制台窗口
 *
 * 用法（在 desktop 目录，必须用 Node 22 运行）：
 *   npm run build
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'release');
const SRC = path.join(ROOT, 'src');
const USER_SCRIPT = path.resolve(ROOT, '..', 'sysu-lms-auto-next.user.js');
const NODE = process.execPath;
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const OUTPUT_NAME = 'SYSU-LMS-Auto.exe';

function log(message) { console.log('[build] ' + message); }

function parseUserScript(source) {
  const headerMatch = source.match(/\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/);
  if (!headerMatch) throw new Error('油猴脚本缺少 ==UserScript== 元数据头');
  const meta = {};
  const matches = [];
  for (const line of headerMatch[1].split(/\r?\n/)) {
    const item = line.match(/^\s*\/\/\s*@(\S+)(?:\s+(.*))?$/);
    if (!item) continue;
    const key = item[1];
    const value = (item[2] || '').trim();
    if (key === 'match') matches.push(value);
    else if (!(key in meta)) meta[key] = value;
  }
  const allowedOrigins = [];
  for (const pattern of matches) {
    if (!pattern.startsWith('https://') && !pattern.startsWith('http://')) continue;
    try {
      const origin = new URL(pattern.replace(/\*$/, '')).origin;
      if (origin && origin !== 'null' && !origin.includes('*')) {
        if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
      }
    } catch (e) {}
  }
  if (!allowedOrigins.length) throw new Error('无法从 @match 解析出页面来源白名单');
  if (!meta.version) throw new Error('油猴脚本缺少 @version');

  const defaultsMatch = source.match(/const DEFAULTS = (\{[\s\S]*?\n\s*\});/);
  if (!defaultsMatch) throw new Error('油猴脚本中找不到 const DEFAULTS = { ... }; 配置块');
  let defaults;
  try { defaults = Function('"use strict"; return (' + defaultsMatch[1] + ');')(); }
  catch (e) { throw new Error('解析脚本 DEFAULTS 默认配置失败：' + e.message); }
  for (const key of ['startId', 'endId', 'skipIds', 'base', 'tail', 'jumpDelay', 'maxMin', 'noVideoWait', 'mute']) {
    if (defaults[key] === undefined) throw new Error('脚本 DEFAULTS 缺少配置项：' + key);
  }
  return {
    meta: {
      name: 'SYSU LMS Auto',
      appVersion: require(path.join(ROOT, 'package.json')).version,
      version: meta.version,
      scriptName: meta.name || 'SYSU LMS 自动连播',
      description: meta.description || '',
      allowedOrigins,
      userScriptMatches: matches
    },
    defaults
  };
}

function prepareGenerated() {
  const userScript = fs.readFileSync(USER_SCRIPT, 'utf8');
  const dashboardHtml = fs.readFileSync(path.join(SRC, 'dashboard.html'), 'utf8');
  const { meta, defaults } = parseUserScript(userScript);
  const embedded = { meta, defaults, userScript, dashboardHtml };
  fs.mkdirSync(SRC, { recursive: true });
  fs.writeFileSync(path.join(SRC, 'generated.js'),
    '// 构建时生成：请修改 sysu-lms-auto-next.user.js / src/dashboard.html 后重新运行 tools/build.js\n' +
    'module.exports = ' + JSON.stringify(embedded) + ';\n', 'utf8');
  log(`读取用户脚本 v${meta.version}（${Buffer.byteLength(userScript, 'utf8')} 字节），来源：${meta.allowedOrigins.join(', ')}`);
  log(`读取控制台 HTML（${Buffer.byteLength(dashboardHtml, 'utf8')} 字节），默认 ${defaults.startId}–${defaults.endId}`);
  return { meta, defaults, userScript, dashboardHtml };
}

function bundle() {
  const esbuild = require('esbuild');
  fs.mkdirSync(BUILD, { recursive: true });
  log('打包 JS（esbuild）…');
  esbuild.buildSync({
    entryPoints: [path.join(SRC, 'bootstrap.js')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: path.join(BUILD, 'app.cjs'),
    minify: true,
    legalComments: 'none',
    logLevel: 'warning'
  });
  const size = fs.statSync(path.join(BUILD, 'app.cjs')).size;
  log(`bundle 大小：${(size / 1024).toFixed(1)} KB`);
}

function seaBlob() {
  const cfg = {
    main: path.join(BUILD, 'app.cjs'),
    output: path.join(BUILD, 'sea.blob'),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false
  };
  const cfgFile = path.join(BUILD, 'sea-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  log('生成 SEA blob…');
  execFileSync(NODE, ['--experimental-sea-config', cfgFile], { stdio: 'inherit', cwd: ROOT });
  if (!fs.existsSync(cfg.output)) throw new Error('SEA blob 未生成');
}

async function writeResources(exe) {
  const icon = path.join(ROOT, 'assets', 'icon.ico');
  const options = {
    'version-string': {
      CompanyName: 'SYSU LMS Auto',
      FileDescription: 'SYSU LMS 自动连播',
      ProductName: 'SYSU LMS Auto',
      OriginalFilename: OUTPUT_NAME
    },
    'file-version': '1.0.0.0',
    'product-version': '1.0.0.0'
  };
  if (fs.existsSync(icon)) options.icon = icon;
  try {
    await require('rcedit')(exe, options);
    log(fs.existsSync(icon) ? '已写入图标与版本信息' : '已写入版本信息（未找到 assets/icon.ico，使用默认图标）');
  } catch (e) {
    log('跳过图标/版本信息：' + ((e && e.message) || e));
  }
}

function inject(exe, blob) {
  const postject = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
  if (!fs.existsSync(postject)) throw new Error('找不到 postject：' + postject);
  log('注入 SEA blob → ' + path.basename(exe));
  execFileSync(NODE, [postject, exe, 'NODE_SEA_BLOB', blob,
    '--sentinel-fuse', FUSE, '--overwrite'], { stdio: 'inherit', cwd: ROOT });
}

function setSubsystem(exe, subsystem) {
  const buffer = fs.readFileSync(exe);
  if (buffer.toString('ascii', 0, 2) !== 'MZ') throw new Error('不是有效的 PE 文件');
  const peOffset = buffer.readUInt32LE(0x3c);
  if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('不是有效的 PE 文件（缺 PE 签名）');
  const optionalMagic = buffer.readUInt16LE(peOffset + 24);
  if (optionalMagic !== 0x20b) throw new Error('不是 PE32+ (x64) 可执行文件：0x' + optionalMagic.toString(16));
  const subOffset = peOffset + 24 + 68;
  const current = buffer.readUInt16LE(subOffset);
  if (current !== subsystem) {
    buffer.writeUInt16LE(subsystem, subOffset);
    fs.writeFileSync(exe, buffer);
  }
  log(`${path.basename(exe)} PE subsystem ${current} → ${subsystem}（GUI，双击无黑窗）`);
}

async function main() {
  const major = Number(String(process.versions.node).split('.')[0]);
  if (major < 22) throw new Error(`需要 Node 22 或更高版本来打包，当前是 ${process.versions.node}`);
  if (!process.versions.node.startsWith('22.')) log(`提示：已在 Node ${process.versions.node} 上打包，推荐使用 Node 22.23.4`);
  if (!fs.existsSync(USER_SCRIPT)) throw new Error('找不到用户脚本：' + USER_SCRIPT);
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'esbuild'))) throw new Error('未安装依赖，请先在 desktop 目录运行 npm install');
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'postject'))) throw new Error('未安装 postject');
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'rcedit'))) throw new Error('未安装 rcedit');

  const embedded = prepareGenerated();
  bundle();
  seaBlob();

  fs.mkdirSync(DIST, { recursive: true });
  const exe = path.join(DIST, OUTPUT_NAME);
  const blob = path.join(BUILD, 'sea.blob');
  // 只清理本脚本自己的固定产物，不删除运行期数据。
  if (path.resolve(exe) !== path.join(DIST, OUTPUT_NAME)) throw new Error('无效的输出路径');
  try { fs.rmSync(exe, { force: true }); } catch (e) { throw new Error('无法覆盖旧版 exe（是否仍在运行？）：' + e.message); }
  fs.copyFileSync(NODE, exe);
  log(`基础 Node 运行时：${NODE}（${process.versions.node}）`);
  await writeResources(exe);
  inject(exe, blob);
  setSubsystem(exe, 2);
  fs.rmSync(blob, { force: true });

  const sizeMb = (fs.statSync(exe).size / 1024 / 1024).toFixed(1);
  log('完成：' + exe + '（' + sizeMb + ' MB）');
  log(`内嵌脚本 v${embedded.meta.version}；双击后运行数据写入 %LOCALAPPDATA%\\SYSU-LMS-Auto`);
}

main().catch(error => {
  console.error('[build] 失败：' + ((error && error.stack) || error));
  process.exit(1);
});
