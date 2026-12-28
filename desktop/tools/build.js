'use strict';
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

prepareGenerated();
