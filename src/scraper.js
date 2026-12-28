/**
 * VOAT講師マイページ 高速スクレイピングモジュール
 */

// ブラウザコンテキスト内で現在選択されている日付の稼働枠およびレッスン情報を抽出（単体テストからも直接呼び出し可能）
function extractCurrentDateReservationsInPage() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1; // 1-12

  let year = currentYear;
  const yearInput = document.querySelector('input.cur-year');
  if (yearInput && yearInput.value) {
    const parsed = parseInt(yearInput.value.trim(), 10);
    if (!isNaN(parsed) && parsed >= 2020 && parsed <= 2099) {
      year = parsed;
    }
  }

  const dateElement = document.querySelector('.pickup-date');
  const monthDay = dateElement ? (dateElement.innerText || dateElement.textContent || '').trim() : '';
  if (!monthDay) return { success: false, fullDate: '', openSlots: [], data: [] };

  // MM/DD または M/D を YYYY-MM-DD に正規化
  const parts = monthDay.split('/');
  if (parts.length !== 2) return { success: false, fullDate: '', openSlots: [], data: [] };
  const mNum = parseInt(parts[0].trim(), 10);
  const dNum = parseInt(parts[1].trim(), 10);
  if (isNaN(mNum) || isNaN(dNum)) return { success: false, fullDate: '', openSlots: [], data: [] };

  // 【年またぎガード】年末（11月・12月）に翌年（1月〜3月）のデータを処理している場合
  if (currentMonth >= 11 && mNum <= 3 && year <= currentYear) {
    year = currentYear + 1;
  }
  // 逆に年始（1月・2月）に前年（11月・12月）のデータを処理している場合
  if (currentMonth <= 2 && mNum >= 11 && year >= currentYear) {
    year = currentYear - 1;
  }

  const m = String(mNum).padStart(2, '0');
  const d = String(dNum).padStart(2, '0');
  const fullDate = `${year}-${m}-${d}`;

  const getNodeText = (node) => {
    if (!node) return '';
    return (typeof node.innerText === 'string' ? node.innerText : (node.textContent || '')).trim();
  };

  const cleanLessonText = (text) => {
    return (text || '')
      .replace(/欠席フォロー動画を送信する\s*>>/g, '')
      .replace(/動画を送信する\s*>>/g, '')
      .replace(/\n+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  };

  // グループレッスン内の各生徒要素から「生徒名」と「キャンセル有無」を判定するヘルパー
  // （実サイト仕様: class="td-lesson-student student-cancel" + CSS ::after { content: "キャンセル" } を最優先で検知し、
  //   同一要素内・1生徒専用親ラッパー・直後の兄弟ノードのテキスト表記にもフォールバック対応）
  const inspectGroupStudentEntry = (studentEl, lessonCell) => {
    const ownText = getNodeText(studentEl);
    let isCancelled =
      Boolean(studentEl.classList && studentEl.classList.contains('student-cancel')) ||
      ownText.includes('キャンセル');

    // CSS擬似要素 ::after / ::before の content に「キャンセル」が設定されている場合も検知
    if (!isCancelled && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const afterContent = window.getComputedStyle(studentEl, '::after').content || '';
        const beforeContent = window.getComputedStyle(studentEl, '::before').content || '';
        if (afterContent.includes('キャンセル') || beforeContent.includes('キャンセル')) {
          isCancelled = true;
        }
      } catch (_) {}
    }

    let wrapperToRemove = null;
    const siblingNodesToRemove = [];

    // 1生徒専用の親ラッパー要素（他の .td-lesson-student やカテゴリ/備考を含まない <div> 等）
    const parent = studentEl.parentElement;
    if (parent && parent !== lessonCell) {
      const parentStudents = parent.querySelectorAll ? parent.querySelectorAll('.td-lesson-student') : [];
      const hasMeta = parent.querySelector ? Boolean(parent.querySelector('.td-lesson-cat, .td-lesson-bikou')) : false;
      if (parentStudents.length === 1 && !hasMeta) {
        const parentText = getNodeText(parent);
        if (isCancelled || parentText.includes('キャンセル')) {
          isCancelled = true;
          wrapperToRemove = parent;
        }
      }
    }

    // パターンB: 直後の兄弟ノード（次の .td-lesson-student に到達するまで）に「キャンセル」があるか確認
    if (!wrapperToRemove) {
      let sib = studentEl.nextSibling;
      while (sib) {
        if (sib.nodeType === 1) {
          const isNextStudent = (sib.classList && sib.classList.contains('td-lesson-student')) ||
            (sib.querySelector && Boolean(sib.querySelector('.td-lesson-student')));
          if (isNextStudent) break;
          const sibText = getNodeText(sib);
          if (sibText.includes('キャンセル')) {
            isCancelled = true;
            siblingNodesToRemove.push(sib);
            break;
          }
          // 別の情報ブロック（備考やカテゴリなど）に到達したら打ち切り
          if (sib.classList && (sib.classList.contains('td-lesson-cat') || sib.classList.contains('td-lesson-bikou'))) {
            break;
          }
        } else if (sib.nodeType === 3) {
          const t = (sib.textContent || '').trim();
          if (t.includes('キャンセル')) {
            isCancelled = true;
            siblingNodesToRemove.push(sib);
            break;
          }
        }
        sib = sib.nextSibling;
      }
    }

    const name = ownText.replace(/キャンセル/g, '').trim();
    return { name, isCancelled, wrapperToRemove, siblingNodesToRemove };
  };

  const rows = document.querySelectorAll('table.sec tbody tr');
  const openSlots = [];
  const extractedData = [];

  rows.forEach(row => {
    const timeText = getNodeText(row.querySelector('.td-date'));
    let startTime = '', endTime = '';

    // 様々な波ダッシュ・ハイフンに対応（~, 〜, ～, -）
    const timeMatch = timeText.match(/(\d{1,2}:\d{2})\s*[-~〜～]\s*(\d{1,2}:\d{2})/);
    if (timeMatch) {
      startTime = timeMatch[1].trim();
      endTime = timeMatch[2].trim();
    } else if (timeText.includes('~')) {
      const timeParts = timeText.split('~');
      startTime = timeParts[0].trim();
      endTime = timeParts[1].trim();
    }
    if (!startTime || !endTime) return;

    // 【時間2桁ゼロ埋め】9:00 -> 09:00 に確実に正規化
    startTime = startTime.split(':').map(p => p.trim().padStart(2, '0')).join(':');
    endTime = endTime.split(':').map(p => p.trim().padStart(2, '0')).join(':');

    // 30分刻みの稼働スロットを展開して openSlots に登録
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    let cur = sh * 60 + sm;
    const endMin = eh * 60 + em;
    while (cur < endMin) {
      const slotH = String(Math.floor(cur / 60)).padStart(2, '0');
      const slotM = String(cur % 60).padStart(2, '0');
      openSlots.push(`${slotH}:${slotM}`);
      cur += 30;
    }

    const studio = getNodeText(row.querySelector('.td-studio')).replace(/\n/g, ' ');
    const lessonCell = row.querySelector('.td-lesson');
    if (!lessonCell) return;

    const typeEl = lessonCell.querySelector('.td-lesson-cat');
    const type = getNodeText(typeEl);

    const initialRawText = getNodeText(lessonCell);
    if (!initialRawText || initialRawText === '受付中' || initialRawText === '予約可' || initialRawText === '空き') return;

    let rawText = cleanLessonText(initialRawText);
    if (!rawText) return;

    const bikouEls = lessonCell.querySelectorAll('.td-lesson-bikou');
    const content = bikouEls.length > 0 ? getNodeText(bikouEls[0]) : '';
    const studentEls = lessonCell.querySelectorAll('.td-lesson-student');
    let students = Array.from(studentEls).map(el => getNodeText(el)).filter(Boolean);
    let title = rawText || 'レッスン';

    // グループレッスンの事前キャンセル生徒除外（個人レッスン・過去分の出席/欠席には一切触れない）
    const isGroup = /^GROUP\b/i.test(type) || /^GROUP\b/i.test(rawText) || type.includes('グループ');
    if (isGroup && studentEls.length > 0) {
      const entries = Array.from(studentEls).map(el => inspectGroupStudentEntry(el, lessonCell));
      const cancelledCount = entries.filter(e => e.isCancelled).length;

      if (cancelledCount > 0) {
        const activeStudents = entries.filter(e => !e.isCancelled).map(e => e.name).filter(Boolean);

        // グループで全員がキャンセルになった枠はイベントを生成しない（calendarSync.js の差分同期で既存イベントを削除）
        if (activeStudents.length === 0) {
          return;
        }

        // キャンセルでない生徒が1人以上残っている場合は、キャンセル生徒のみ除外してイベントを残す
        students = activeStudents;

        // クローンDOMからキャンセル生徒の要素・ステータス文字を除去してタイトルを再構築
        if (typeof lessonCell.cloneNode === 'function') {
          const clonedCell = lessonCell.cloneNode(true);
          const clonedStudentEls = Array.from(clonedCell.querySelectorAll('.td-lesson-student'));
          clonedStudentEls.forEach((cEl, idx) => {
            const origEntry = entries[idx];
            if (origEntry && origEntry.isCancelled) {
              const cEntry = inspectGroupStudentEntry(cEl, clonedCell);
              if (cEntry.wrapperToRemove && cEntry.wrapperToRemove.parentNode) {
                cEntry.wrapperToRemove.parentNode.removeChild(cEntry.wrapperToRemove);
              } else {
                cEntry.siblingNodesToRemove.forEach(sibNode => {
                  if (sibNode.parentNode) sibNode.parentNode.removeChild(sibNode);
                });
                if (cEl.parentNode) cEl.parentNode.removeChild(cEl);
              }
            }
          });
          const filteredTitle = cleanLessonText(getNodeText(clonedCell));
          if (filteredTitle) {
            title = filteredTitle;
          }
        }
      }
    }

    extractedData.push({ fullDate, startTime, endTime, studio, type, content, students, title });
  });

  return {
    success: true,
    fullDate,
    openSlots: Array.from(new Set(openSlots)),
    data: extractedData,
  };
}

// 現在選択されている日付の稼働枠およびレッスン情報を抽出
async function extractCurrentDateReservations(page) {
  return await page.evaluate(extractCurrentDateReservationsInPage);
}

// 現在表示中の月のすべての日付を取得
async function getReservableDates(page) {
  return await page.evaluate(() => {
    const days = document.querySelectorAll('.flatpickr-day:not(.prevMonthDay):not(.nextMonthDay)');
    return Array.from(days)
      .map(el => {
        const ariaLabel = el.getAttribute('aria-label') || '';
        const dayNumber = parseInt(el.textContent.trim(), 10);
        return { ariaLabel, dayNumber };
      })
      .filter(item => item.ariaLabel && !isNaN(item.dayNumber));
  });
}

// 日付のクリックとAjax/DOM描画完了の確実な待機（API Gateway レスポンス待機により1日ズレを完全防止）
async function selectDateAndWait(page, selector, dayNumber) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // 日付クリックと同時に発生する API Gateway の通信完了を確実に待機
      await Promise.all([
        page.waitForResponse(res => res.url().includes('execute-api') && res.request().method() === 'POST', { timeout: 8000 }).catch(() => null),
        page.click(selector),
      ]);

      // .pickup-date の日付（日番号）がクリック対象と一致するまで待機
      await page.waitForFunction((expectedDay) => {
        const pickupEl = document.querySelector('.pickup-date');
        if (!pickupEl) return false;
        const parts = pickupEl.innerText.trim().split('/');
        if (parts.length !== 2) return false;
        return parseInt(parts[1], 10) === expectedDay;
      }, dayNumber, { timeout: 6000 });

      // レンダリング反映待機 (200ms)
      await page.waitForTimeout(200);
      return true;
    } catch (e) {
      console.warn(`    ⚠️ 日付選択待機リトライ (${attempt}/3): day=${dayNumber}`);
      await page.waitForTimeout(600);
    }
  }
  return false;
}

// 1ヶ月分の全日付を巡回してレッスン情報・稼働枠を取得（当月の過去日は高速スキップ）
async function processMonth(page, isCurrentMonth, todayDate) {
  const monthData = [];
  const dates = await getReservableDates(page);
  if (dates.length === 0) return monthData;

  let skippedCount = 0;
  for (const item of dates) {
    // 【高速化】当月の場合、今日より前の過去日はスキップ（予約変更がないため）
    if (isCurrentMonth && item.dayNumber < todayDate) {
      skippedCount++;
      continue;
    }

    const selector = `.flatpickr-day:not(.prevMonthDay):not(.nextMonthDay)[aria-label="${item.ariaLabel}"]`;
    const ok = await selectDateAndWait(page, selector, item.dayNumber);
    if (!ok) {
      console.error(`  ❌ 日付の選択・描画待機に失敗しました: ${item.ariaLabel}`);
      continue;
    }

    const extractResult = await extractCurrentDateReservations(page);
    if (extractResult && extractResult.success) {
      const extractedDay = parseInt(extractResult.fullDate.split('-')[2], 10);
      if (extractedDay !== item.dayNumber) {
        console.warn(`  ⚠️ 日付不一致を検知 (期待: ${item.dayNumber}日, 取得: ${extractedDay}日) - スキップします`);
        continue;
      }

      monthData.push({
        fullDate: extractResult.fullDate,
        openSlots: extractResult.openSlots,
        reservations: extractResult.data,
      });

      if (extractResult.data.length > 0) {
        console.log(`    ✅ ${extractResult.fullDate} (${item.ariaLabel}): ${extractResult.data.length} 件のレッスン抽出 (稼働: ${extractResult.openSlots.length} 枠)`);
      } else {
        console.log(`    ℹ️ ${extractResult.fullDate} (${item.ariaLabel}): 予約0件 (稼働: ${extractResult.openSlots.length} 枠)`);
      }
    }
  }

  if (skippedCount > 0) {
    console.log(`  ⚡ 当月の過去日 ${skippedCount} 日分をスキップして高速化しました。`);
  }

  return monthData;
}

/**
 * VOATマイページから指定月数分のデータをスクレイピングする（一時的な通信エラー時の自動リトライ・不完全データ防止機能付き）
 * @param {string} loginId ログインID
 * @param {string} password パスワード
 * @param {number} monthsToProcess 処理月数（デフォルト3）
 * @returns {Promise<Array>} 取得データ配列
 */
async function scrapeVoatReservations(loginId, password, monthsToProcess = 3) {
  const { chromium } = require('playwright');
  const MAX_SCRAPE_ATTEMPTS = 2;

  for (let attempt = 1; attempt <= MAX_SCRAPE_ATTEMPTS; attempt++) {
    console.log(`ブラウザを起動しています... (試行 ${attempt}/${MAX_SCRAPE_ATTEMPTS})`);
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
    const page = await context.newPage();

    try {
      console.log('ログインページにアクセスしています...');
      await page.goto('https://www.voat.co.jp/instmypage/login.html', { waitUntil: 'networkidle', timeout: 30000 });

      console.log('ログイン情報を入力しています...');
      await page.fill('input[type="text"]', loginId);
      await page.fill('input[type="password"]', password);
      await page.click('input[value="ログイン"]');

      console.log('ログイン完了を待機しています...');
      try {
        await page.waitForURL('**/instmypage/', { timeout: 20000 });
        console.log('ログインに成功しました。');
      } catch (urlErr) {
        await page.screenshot({ path: 'login_error.png' }).catch(() => {});
        throw new Error('マイページに遷移できませんでした。IDまたはパスワードが誤っているか、VOATサーバーが応答していません。');
      }
      await page.waitForTimeout(1000);

      console.log('レッスン情報ページに移動しています...');
      await page.goto('https://www.voat.co.jp/instmypage/lesson.html', { waitUntil: 'networkidle', timeout: 30000 });
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(1500);

      const allDaysData = [];
      const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
      const todayDate = now.getDate();

      for (let m = 0; m < monthsToProcess; m++) {
        if (m > 0) {
          const prevMonthText = await page.evaluate(() => document.querySelector('.cur-month')?.textContent?.trim() || '');
          let monthChanged = false;
          for (let navTry = 1; navTry <= 3; navTry++) {
            await page.click('.flatpickr-next-month');
            try {
              await page.waitForFunction((oldMonth) => {
                const currentMonth = document.querySelector('.cur-month')?.textContent?.trim() || '';
                return currentMonth !== '' && currentMonth !== oldMonth;
              }, prevMonthText, { timeout: 6000 });
              monthChanged = true;
              break;
            } catch (_) {
              console.warn(`  ⚠️ 翌月への切り替えリトライ (${navTry}/3)...`);
              await page.waitForTimeout(500);
            }
          }
          if (!monthChanged) {
            throw new Error(`カレンダーの翌月切り替えに失敗しました (前月表示: ${prevMonthText})`);
          }
          await page.waitForTimeout(800);
        }

        const monthLabel = await page.evaluate(() => {
          const month = document.querySelector('.cur-month')?.textContent?.trim() || '';
          const year = document.querySelector('input.cur-year')?.value || '';
          return `${year}年 ${month}`;
        });

        console.log(`\n📅 ${monthLabel} を処理中...`);
        const isCurrentMonth = (m === 0);
        const monthRes = await processMonth(page, isCurrentMonth, todayDate);
        allDaysData.push(...monthRes);
      }

      if (allDaysData.length === 0) {
        throw new Error('VOATマイページから日付データを1日分も取得できませんでした（メンテナンスまたは通信不良の可能性があります）。');
      }

      return allDaysData;
    } catch (err) {
      if (attempt < MAX_SCRAPE_ATTEMPTS) {
        console.warn(`⚠️ スクレイピング中に一時的なエラーが発生したため、5秒後に自動リトライします (${attempt}/${MAX_SCRAPE_ATTEMPTS}): ${err.message}`);
        await new Promise(r => setTimeout(r, 5000));
      } else {
        throw err;
      }
    } finally {
      console.log('ブラウザを終了しています...');
      await browser.close().catch(() => {});
    }
  }
}

module.exports = {
  scrapeVoatReservations,
  extractCurrentDateReservationsInPage,
};
