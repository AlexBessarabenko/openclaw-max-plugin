/**
 * Adapted from aspalagin/openclaw-max src/format.ts (MIT, Copyright (c) 2026 Arseniy Palagin).
 * Standard markdown -> MAX markdown dialect, verified against live MAX markup.
 */
/**
 * Конвертер форматирования OpenClaw/стандартный markdown → MAX markdown.
 *
 * Что MAX разбирает сам (живая проба 10.10.2026, body.markup из GET /messages):
 * `**`/`__` жирный, `*`/`_` курсив, `~~` зачёркнутый, `++` подчёркнутый,
 * `^^` выделение, `код` и ```блоки```, ссылки, упоминания
 * [Имя](max://user/user_id), `# заголовок` (один уровень; setext `===` тоже),
 * `> цитата` и экранирование `\`. Это НЕ трогаем.
 *
 * Что конвертируем (MAX показывает сырым или теряет):
 * - pipe-таблицы — штатным convertMarkdownTables ядра (меняет только диапазоны
 *   таблиц). Без `markdown.tables` (умолчание) каждая таблица по своей ширине:
 *   узкая — моноширинным блоком, широкая — пунктами. Явный режим — как в ядре:
 *   bullets — пункт на ячейку, code — моноширинный блок, block → code
 *   (нативных таблиц в MAX нет), off — как есть;
 * - `##`…`######` → `#`: уровни 2–6 MAX снимает без разметки;
 * - горизонтальные линии `---`, `***`, `___` → `───`: MAX оставляет их сырыми,
 *   `* * *` превращает во вложенные списки, а `---` под строкой текста
 *   съедает вместе с её форматом (setext-заголовок второго уровня);
 * - `==текст==` → `^^текст^^`;
 * - `<u>…</u>` → `++…++`: подчёркивание тегом MAX в markdown не понимает.
 *
 * Заголовки и линии меняются только вне fenced-блоков, инлайн-замены — вне
 * inline-кода, fenced-блоков и URL. Повторный вызов ничего не меняет, поэтому
 * текст можно подготовить до разбиения на части, а send.ts пройдёт по каждой
 * части ещё раз.
 */
/** channels.max.markdown.tables (и accounts.<id>.markdown.tables). */
export type MaxMarkdownTableMode = 'off' | 'bullets' | 'code' | 'block';
/** Режим таблиц для toMaxMarkdown: auto — markdown.tables не задан, режим по ширине таблицы. */
export type MaxTableMode = Exclude<MaxMarkdownTableMode, 'block'> | 'auto';
/**
 * Умолчание, которое видит ядро (messaging.defaultMarkdownTableMode). Режима
 * «по ширине» в MarkdownTableMode ядра нет, а ядро по этому значению решает
 * две вещи: добавлять ли в групповой промпт «Avoid Markdown tables» (да для
 * всего, кроме block/off) и что вернёт resolveMarkdownTableMode для MAX без
 * конфига. bullets: подсказка остаётся — нативных таблиц в MAX нет, широкая
 * таблица в группе станет длинным списком; а если кто-то сконвертирует текст
 * для MAX по этому ответу, пункты не развалятся на телефоне. block солгал бы
 * ядру о нативных таблицах, off — о сырых.
 */
export declare const MAX_DECLARED_TABLE_MODE: MaxMarkdownTableMode;
/**
 * Самая широкая таблица, которая без markdown.tables уходит моноширинным
 * блоком: ширина строки блока в колонках. Блок кода в MAX не прокручивается,
 * длинная строка переносится и таблица разваливается; на обычном телефоне
 * в блок влезает 34–38 моноширинных символов (демо 10.10.2026). Шире — пункты.
 */
export declare const MAX_NARROW_TABLE_WIDTH = 36;
/**
 * Режим таблиц аккаунта: accounts.<id> наследует channels.max.markdown
 * (accounts.ts). Не задан — auto; block → code: нативных таблиц в MAX нет.
 */
export declare function resolveMaxTableMode(config?: {
    markdown?: {
        tables?: MaxMarkdownTableMode;
    };
}): MaxTableMode;
/** Ширина в моноширинных колонках: эмодзи и CJK — 2, метки и невидимые — 0, прочее — 1. */
export declare function displayWidth(text: string): number;
/** Ширина строки моноширинного блока таблицы, как его строит ядро: `| ячейка | … |`, колонка не уже 3. */
export declare function codeTableWidth(headers: string[], rows: string[][]): number;
/**
 * Конвертирует OpenClaw/стандартный markdown в MAX markdown, не затрагивая
 * содержимое inline-кода, fenced-блоков и URL. Таблицы конвертируются, только
 * если передан `tableMode` (режим аккаунта, resolveMaxTableMode).
 */
export declare function toMaxMarkdown(text: string, options?: {
    tableMode?: MaxMarkdownTableMode | 'auto';
}): string;
//# sourceMappingURL=format.d.ts.map