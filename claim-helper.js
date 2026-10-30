/* ============================================================
   Epic 免费游戏助手 - 页面内领取助手 (v1.2)
   仅在 background 登记的待领取标签页中生效：
   自动勾选协议、点击「获取 / 下订单」，遇到人机验证立即停手。
   ============================================================ */

(() => {
  const LOG = '[Epic助手]';

  // Epic 商店中文/英文界面的按钮文案
  const PRODUCT_TEXTS = ['获取', '免费获取', '立即获取', 'Get', 'Get Free'];
  const CHECKOUT_TEXTS = ['下订单', '确认订单', '立即下单', '完成订单', 'Place Order', 'Place order'];
  const CAPTCHA_SELECTOR =
    'iframe[src*="hcaptcha" i], iframe[src*="recaptcha" i], [id*="hcaptcha" i], [class*="hcaptcha" i]';
  const SUCCESS_RE = /(已添加到您的库|已加入您的库|已添加到您的游戏库|已在库中|已拥有|购买成功|感谢您的购买)/;
  const CAPTCHA_TEXT_RE = /verify you are human|请完成.{0,10}验证|确认您是真人/i;

  const MAX_PRODUCT_CLICKS = 2;
  const MAX_CHECKOUT_CLICKS = 2;
  const TIMEOUT_MS = 90 * 1000;
  const RETRY_DELAY_MS = 1500;

  let context = null;
  let finished = false;
  let productClicks = 0;
  let checkoutClicks = 0;
  let lastClickAt = 0;
  const startedAt = Date.now();

  init();

  async function init() {
    context = await send({ action: 'claimContext', url: location.href });

    // background 可能还没登记完任务，稍后重试一次
    if (!context?.active) {
      await delay(RETRY_DELAY_MS);
      context = await send({ action: 'claimContext', url: location.href });
    }

    if (!context?.active) return;

    console.log(LOG, '开始自动领取:', context.title || context.offerId);
    setInterval(tick, 1000);
    tick();
  }

  async function tick() {
    if (finished || !context?.active) return;

    if (Date.now() - startedAt > TIMEOUT_MS) {
      return finish('failed', '等待页面响应超时，请手动完成领取');
    }

    // 人机验证一出现就停手，交给用户完成
    if (detectCaptcha()) {
      return finish('blocked', '页面出现人机验证，请手动完成后点击「我已领取」');
    }

    // Epic 报错页（例如 400）不用继续等，直接结束
    const pageError = detectPageError();
    if (pageError) {
      return finish('failed', `Epic 页面报错：${pageError}`);
    }

    const isCheckout = /\/purchase(\/|$)/.test(location.pathname);
    const isProduct = /\/p\//.test(location.pathname);

    if ((isCheckout || isProduct) && detectSuccess()) return finish('claimed', '');

    if (isCheckout) {
      if (checkoutClicks >= MAX_CHECKOUT_CLICKS) return;

      checkAgreement();

      const btn = findButton(CHECKOUT_TEXTS);
      if (!btn || !canClick()) return;

      checkoutClicks += 1;
      console.log(LOG, `点击「${normalizeText(btn.textContent)}」`);
      btn.click();
      return;
    }

    if (isProduct) {
      if (productClicks >= MAX_PRODUCT_CLICKS) return;

      const btn = findButton(PRODUCT_TEXTS);
      if (!btn || !canClick()) return;

      productClicks += 1;
      console.log(LOG, `点击「${normalizeText(btn.textContent)}」`);
      btn.click();
    }
  }

  /** 两次点击至少间隔 5 秒，避免页面还没响应就重复下单 */
  function canClick() {
    if (Date.now() - lastClickAt < 5000) return false;
    lastClickAt = Date.now();
    return true;
  }

  /** 勾选「同意最终用户许可协议」这类复选框 */
  function checkAgreement() {
    for (const box of document.querySelectorAll('input[type="checkbox"]')) {
      if (box.checked) continue;

      const holder = box.closest('label') || box.parentElement;
      const label = normalizeText(holder?.textContent);

      if (/同意|agree|许可|license/i.test(label)) {
        console.log(LOG, '勾选协议');
        box.click();
      }
    }
  }

  /** 先精确匹配，再包含匹配，避免误点「获取帮助」之类 */
  function findButton(texts) {
    const candidates = [...document.querySelectorAll('button, [role="button"]')]
      .filter(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true');

    for (const el of candidates) {
      if (texts.includes(normalizeText(el.textContent))) return el;
    }

    for (const el of candidates) {
      const text = normalizeText(el.textContent);
      if (text && texts.some(t => text.includes(t))) return el;
    }

    return null;
  }

  function detectCaptcha() {
    if (document.querySelector(CAPTCHA_SELECTOR)) return true;

    const text = document.body?.innerText || '';
    return CAPTCHA_TEXT_RE.test(text);
  }

  function detectPageError() {
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
    const match = text.match(/发生意外错误[^。]{0,60}|Something went wrong[^.]{0,60}|Account id is missing/i);
    return match ? match[0].trim() : null;
  }

  function detectSuccess() {
    if (/thank|success|confirmation/i.test(location.pathname)) return true;

    const text = (document.querySelector('main') || document.body)?.innerText || '';
    return SUCCESS_RE.test(text);
  }

  function finish(status, reason) {
    if (finished) return;

    finished = true;
    console.log(LOG, '领取流程结束:', status, reason || '');
    send({
      action: 'claimResult',
      offerId: context.offerId,
      status,
      reason,
      url: location.href
    });
  }

  function normalizeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function send(msg) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(msg, resp => {
          // 读取 lastError，避免未处理的消息通道错误
          void chrome.runtime.lastError;
          resolve(resp);
        });
      } catch {
        resolve(null);
      }
    });
  }
})();
