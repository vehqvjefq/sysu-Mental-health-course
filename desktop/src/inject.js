'use strict';

/**
 * 生成 Page.addScriptToEvaluateOnNewDocument 用的注入程序。
 *
 * 这里刻意不直接依赖 Tampermonkey 的安排：
 *  - 只在允许的 LMS 来源里执行（等价于原脚本的 @match）；
 *  - 只在课程路径执行，登录页、统一认证页和 LMS 其他页面不注入；
 *  - 访客/未登录提示页不启动脚本，交给桌面外壳引导到统一认证；
 *  - 等到 DOMContentLoaded 后再执行（等价于 @run-at document-idle，并保证 document.body 已存在）；
 *  - 把运行时配置放进 __SYSU_LMS_AUTO_CONFIG__，原始 .user.js 仍可单独在油猴里使用。
 */
function buildBootstrap(embedded, config) {
  const overrides = {
    mute: config.mute,
    startId: config.startId,
    endId: config.endId,
    skipIds: config.skipIds,
    base: config.base,
    tail: config.tail,
    jumpDelay: config.jumpDelay,
    maxMin: config.maxMin,
    noVideoWait: config.noVideoWait
  };
  const overrideJson = JSON.stringify(overrides).replace(/</g, '\\u003c');
  const originsJson = JSON.stringify(config.allowedOrigins);
  let coursePath = '';
  try { coursePath = new URL(config.base).pathname; } catch (e) {}
  const coursePathJson = JSON.stringify(coursePath);
  const userScript = embedded.userScript;

  return `(() => {
  const ALLOWED = new Set(${originsJson});
  let allowed = false, onCoursePath = false;
  try {
    allowed = ALLOWED.has(location.origin);
    onCoursePath = Boolean(${coursePathJson}) && location.pathname === ${coursePathJson};
  } catch (e) {}
  if (!allowed || !onCoursePath) return;
  if (window.__SYSU_LMS_AUTO__ || window.__SYSU_LMS_AUTO_BOOTING__) return;
  window.__SYSU_LMS_AUTO_CONFIG__ = ${overrideJson};
  const boot = () => {
    if (window.__SYSU_LMS_AUTO__ || window.__SYSU_LMS_AUTO_BOOTING__) return;
    window.__SYSU_LMS_AUTO_BOOTING__ = true;
    try {
      // 真实 LMS 未登录时会直接渲染访客提示页（其中仍带有隐藏的登录表单）。
      // 这种页面必须停在原地等待用户登录，不能启动“无视频自动跳过”的脚本。
      const pageBody = document.body;
      if (!pageBody) return;
      if (pageBody.classList && pageBody.classList.contains('notloggedin')) return;
      const loginInfo = pageBody.querySelector('.logininfo');
      if (loginInfo && /访客帐号|尚未登录/.test(loginInfo.textContent || '')) return;
      const notice = pageBody.querySelector('#notice');
      if (notice && /并不对学生开放/.test(notice.textContent || '')) return;
      // ---- 内嵌的 sysu-lms-auto-next.user.js ----
${userScript}
      // ---- 内嵌脚本结束 ----
    } catch (e) {
      window.__SYSU_LMS_AUTO_BOOT_ERROR__ = String((e && e.stack) || e);
      console.error('[SYSU-LMS-Auto] 脚本注入异常', e);
    } finally {
      window.__SYSU_LMS_AUTO_BOOTING__ = false;
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 0), { once: true });
  } else {
    setTimeout(boot, 0);
  }
})();`;
}

module.exports = { buildBootstrap };
