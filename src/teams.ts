import type { BrowserContext, Page, Request } from 'playwright';
import { logger } from './logger.js';
import { buildCurlCommand, findVisibleLocator, hardReload, assertNotOnLoginPage, ServiceLoginRequiredError } from './curl-utils.js';

const SEARCH_USERS_URL_PATTERN = /searchUsers/i;

/** Chờ "cho có" — Teams là SPA, mạng gần như không bao giờ thực sự "idle". */
async function softWaitNetworkIdle(page: Page, timeout = 8000): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
}

/**
 * Mở Teams, search 1 email bất kỳ để trigger request tới "searchUsers", bắt lại request đó
 * (URL + method + toàn bộ header, gồm cả cookie/authorization) rồi dựng thành 1 lệnh cURL —
 * dùng để dán vào form upload của meetscript.io (form đó cần đúng session Teams còn hiệu lực).
 */
export async function fetchTeamsSearchCurl(
  context: BrowserContext,
  downloadDir: string,
  probeEmail = 'thanh@nscsoftware.com',
): Promise<string> {
  const page = await context.newPage();
  try {
    await page.goto('https://teams.live.com/v2/', { waitUntil: 'domcontentloaded' });
    // Reload cứng (bỏ qua cache, tương đương Ctrl+Shift+R) trước khi search — nghi ngờ bản JS/
    // token cũ trong cache khiến request bắt được trước đó không hợp lệ dù có vẻ đúng cấu trúc.
    await hardReload(page);
    await softWaitNetworkIdle(page);
    assertNotOnLoginPage(page, 'Teams');

    const requestPromise: Promise<Request> = page.waitForRequest(SEARCH_USERS_URL_PATTERN, { timeout: 30_000 });
    // Gắn ngay 1 catch rỗng để Node không coi promise này là "unhandled rejection" nếu nó
    // timeout SỚM hơn lúc mình thật sự `await` nó ở dưới (vd khi ô search chưa tìm thấy và các
    // bước phía trên đang chờ riêng) — Node mặc định CRASH cả tiến trình khi gặp unhandled
    // rejection, nuốt luôn thông báo lỗi thật (đã xảy ra đúng vậy ở lần chạy trước).
    requestPromise.catch(() => {});

    // Đây là 1 ô input DUY NHẤT nhưng placeholder tự đổi chữ sau khi bấm vào — lúc đầu placeholder
    // chung chung (khớp /search/i), sau khi click mới đổi thành "Look for people, messages, files
    // and more". Playwright tìm lại phần tử theo ĐÚNG tiêu chí selector mỗi lần thao tác, nên nếu
    // fill() dùng lại locator cũ (theo placeholder ban đầu) thì sau khi placeholder đổi, nó không
    // còn khớp gì nữa và bị treo. Phải bấm mở bằng 1 lượt tìm, rồi TÌM LẠI theo placeholder mới
    // trước khi gõ chữ.
    const initialTrigger = await findVisibleLocator(
      [
        page.getByPlaceholder(/search/i).first(),
        page.getByRole('searchbox').first(),
        page.locator('[aria-label*="search" i]').first(),
        page.locator('input[type="search"]').first(),
      ],
      10_000,
    );
    if (!initialTrigger) {
      assertNotOnLoginPage(page, 'Teams');
      throw new Error('Không tìm thấy ô/nút search ban đầu trên Teams (đã thử placeholder/role/aria-label/input).');
    }
    await initialTrigger.click();

    const expandedSearchBox = await findVisibleLocator(
      [page.getByPlaceholder(/look for people/i).first(), page.getByPlaceholder(/search/i).first()],
      10_000,
    );
    if (!expandedSearchBox) {
      throw new Error('Bấm mở ô search xong nhưng không tìm lại được ô để gõ chữ (placeholder đổi khác dự kiến).');
    }
    await expandedSearchBox.fill(probeEmail);

    const request = await requestPromise;
    const headers = await request.allHeaders();
    const postData = request.postData();
    const curl = buildCurlCommand(request.url(), request.method(), headers, postData);
    logger.info(
      `Đã bắt được request "searchUsers" từ Teams (${request.method()} ${request.url().slice(0, 80)}..., ` +
        `body: ${postData ? `${postData.length} ký tự` : '(không có)'}).`,
    );
    return curl;
  } catch (err) {
    const debugPath = `${downloadDir}/debug-teams-${Date.now()}.png`;
    await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
    logger.error(`Lỗi khi lấy cURL từ Teams — đã lưu ảnh debug: ${debugPath}`);
    if (!(err instanceof ServiceLoginRequiredError) && /^https:\/\/(login\.live\.com|login\.microsoftonline\.com|login\.microsoft\.com)\//i.test(page.url())) {
      throw new ServiceLoginRequiredError('Teams');
    }
    throw err;
  } finally {
    await page.close().catch(() => {});
  }
}
