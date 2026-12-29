// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      0.3
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
 baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

                const v = document.createElement('video');
                v.id = 'v';
                v.playsInline = true;
                v.controls = true;
                v.tabIndex = 0;

                let currentSrc = videoSrc;
                let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
                let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
                ? payload.urls.filter(u => looksLikeVideoUrl(u))
                : [];
                const failedSrcs = new Set();
                let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
                let pendingRestoreTime = null; // null — взять сохранённую позицию
                let pendingResumePlay = false;

                function loadNewSource(url, opts) {
                    if (!url || url === currentSrc) return;
                    const oldCanon = canonicalPath(currentSrc);
                    const newCanon = canonicalPath(url);
                    const sameItem = !!oldCanon && oldCanon === newCanon;
                    const wasPlaying = !v.paused && !v.ended;
                    const prevTime = v.currentTime || 0;

                    currentSrc = url;
                    saveKey = 'z_pos_' + hashStr(newCanon || url);
                    if (sameItem) {
                        // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                        pendingRestoreTime = prevTime;
                        pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
                    } else {
                        pendingRestoreTime = null;
                        pendingResumePlay = !!(opts && opts.autoplay);
                    }
                    try { v.src = url; } catch (e) {}
                    p.innerText = 'PLAY';
                }

                v.addEventListener('loadedmetadata', () => {
                    let t = pendingRestoreTime;
                    pendingRestoreTime = null;
                    if (t === null) {
                        const saved = localStorage.getItem(saveKey);
                        if (saved) t = parseFloat(saved);
                    }
                    if (t !== null && isFinite(t) && t > 1) {
                        try {
                            const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                            v.currentTime = Math.min(t, maxT);
                        } catch (e) {}
                    }
                    if (pendingResumePlay) {
                        pendingResumePlay = false;
                        const pr = v.play();
                        if (pr && pr.catch) pr.catch(() => {});
                    }
                });

                v.addEventListener('timeupdate', () => {
                    if (currentSrc && v.currentTime > 1) {
                        try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
                    }
                });
                v.addEventListener('play', () => { p.innerText = 'STOP'; });
                v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
                v.addEventListener('error', () => {
                    if (!v.getAttribute('src')) return;
                    if (currentSrc) failedSrcs.add(currentSrc);
                    const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
                    if (next) { loadNewSource(next); return; }
                    // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
                    // и ждём следующую актуальную ссылку из хранилища
                    try { v.removeAttribute('src'); v.load(); } catch (e) {}
                    p.innerText = 'PLAY';
                });

                setTimeout(() => { if (v) v.focus(); }, 200);

                p.onclick = () => { v.paused ? v.play() : v.pause(); };

                f.onclick = () => {
                    const el = document.documentElement;
                    if (!document.fullscreenElement && !document.mozFullScreenElement) {
                        if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
                    } else {
                        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    }
                    setTimeout(() => v.focus(), 80);
                };

                let popupTimer = null;
                function showPlayerPopup(text) {
                    let el = document.getElementById('zona-popup');
                    if (!el) {
                        el = document.createElement('div');
                        el.id = 'zona-popup';
                        el.className = 'zona-popup';
                        document.body.appendChild(el);
                    }
                    el.textContent = text;
                    el.classList.add('is-visible');
                    clearTimeout(popupTimer);
                    popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
                }

                function updateNextButton() {
                    if (!nextBtn) return;
                    nextBtn.style.display = seriesInfo ? 'flex' : 'none';
                    nextBtn.title = seriesInfo ? 'Следующая серия' : '';
                }

                async function resolveNextEpisode() {
                    if (!seriesInfo) return null;
                    const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
                    const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
                    const curEpNum = Number(seriesInfo.episode) || 0;
                    let idx = eps.findIndex(e => String(e.id) === curId);
                    if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
                    let next = null;
                    if (idx >= 0) {
                        if (idx + 1 < eps.length) next = eps[idx + 1];
                    } else {
                        next = eps.find(e => Number(e.episode) > curEpNum) || null;
                    }
                    if (next) {
                        return {
                            season: Number(seriesInfo.season) || 1,
 episode: Number(next.episode),
 id: String(next.id),
 title: next.title || '',
 episodes: eps
                        };
                    }
                    // Последняя серия сезона — ищем первый эпизод следующего сезона
                    const curSeason = Number(seriesInfo.season) || 1;
                    const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
                    const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                    .sort((a, b) => Number(a.season) - Number(b.season))[0];
                    if (!nextSeason) return null;
                    const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
                    const res = await fetch(href, { credentials: 'same-origin' });
                    if (!res.ok) throw new Error('season HTTP ' + res.status);
                    const html = await res.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const nextEps = parseEpisodesFromDoc(doc);
                    if (!nextEps.length) return null;
                    const first = nextEps[0];
                    return {
                        season: Number(nextSeason.season),
 episode: Number(first.episode),
 id: String(first.id),
 title: first.title || '',
 episodes: nextEps
                    };
                }

                async function fetchEpisodeVideoUrl(id) {
                    let lastErr = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const head = await fetch('/ajax/video', {
                                method: 'HEAD',
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                            });
                            const dateHdr = head.headers.get('date');
                            const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                            const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                            const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                                credentials: 'same-origin',
                                cache: 'no-store',
                                headers: {
                                    'X-Requested-With': 'XMLHttpRequest',
                                    'Accept': 'application/json, text/javascript, */*; q=0.01'
                                }
                            });
                            if (!res.ok) throw new Error('video HTTP ' + res.status);
                            const data = await res.json();
                            const url = data && data.url ? String(data.url) : '';
                            if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                            return url;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                        }
                    }
                    throw lastErr || new Error('video fetch failed');
                }

                function persistPlayerEpisode(url, series) {
                    try {
                        const payload = JSON.stringify({
                            url: url,
                            pageUrl: (series && series.baseUrl) || location.href,
                                                       ts: Date.now(),
                                                       urls: [url],
                                                       series: series || null
                        });
                        if (typeof GM.setValue === 'function') {
                            try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                            try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                        }
                    } catch (e) {}
                }

                let switchingEpisode = false;
                async function goToNextEpisode() {
                    if (switchingEpisode || !seriesInfo) return;
                    switchingEpisode = true;
                    try {
                        const next = await resolveNextEpisode();
                        if (!next) {
                            showPlayerPopup('Больше серий нет');
                            return;
                        }
                        const nextUrl = await fetchEpisodeVideoUrl(next.id);
                        seriesInfo = Object.assign({}, seriesInfo, {
                            season: next.season,
                            episode: next.episode,
                            episodeId: next.id,
                            episodeTitle: next.title || '',
                            episodes: next.episodes || seriesInfo.episodes
                        });
                        candidateList = [nextUrl];
                        failedSrcs.clear();
                        loadNewSource(nextUrl, { autoplay: true });
                        updateNextButton();
                        persistPlayerEpisode(nextUrl, seriesInfo);
                    } catch (e) {
                        showPlayerPopup('Не удалось переключить серию');
                    } finally {
                        switchingEpisode = false;
                    }
                }

                if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
                updateNextButton();

                v.addEventListener('ended', () => {
                    p.innerText = 'PLAY';
                    if (seriesInfo) goToNextEpisode();
                });

                    // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
                    function applyLiveValue(raw) {
                        if (!raw) return;
                        const p = parseStoredPayload(raw);
                        if (!p) return;
                        if (minTs && (!p.ts || p.ts < minTs)) return;
                        if (p.series) {
                            seriesInfo = p.series;
                            updateNextButton();
                        }
                        if (!p.url) return;
                        if (!looksLikeVideoUrl(p.url)) return;
                        if (p.urls.length) {
                            candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                            if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
                        }
                        if (p.url !== currentSrc) loadNewSource(p.url);
                    }

                    try {
                        if (typeof GM_addValueChangeListener === 'function') {
                            GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                                if (!remote) return;
                                applyLiveValue(newValue);
                            });
                        }
                    } catch (e) {}

                    // Резервное отслеживание (если слушатель недоступен)
                    let lastPolled = rawCurrent || '';
                    setInterval(async () => {
                        try {
                            const raw = await GM.getValue(STORE_CURRENT, '');
                            if (raw && raw !== lastPolled) {
                                lastPolled = raw;
                                applyLiveValue(raw);
                            }
                        } catch (e) {}
                    }, 1500);

                    v.src = videoSrc;
                    zoomLayer.appendChild(v);

                    initAutoHideUI();
            }

            function installParserHooks() {
                // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
                try {
                    const origFetch = window.fetch;
                    if (typeof origFetch === 'function') {
                        window.fetch = function (input, init) {
                            try {
                                const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                                if (u) noteNetworkUrl(u);
                            } catch (e) {}
                            return origFetch.apply(this, arguments);
                        };
                    }
                } catch (e) {}
                try {
                    const origOpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function (method, url) {
                        try { noteNetworkUrl(String(url)); } catch (e) {}
                        return origOpen.apply(this, arguments);
                    };
                } catch (e) {}
                try {
                    if (typeof PerformanceObserver === 'function') {
                        const po = new PerformanceObserver(list => {
                            try {
                                list.getEntries().forEach(en => {
                                    if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                                });
                            } catch (e) {}
                        });
                        po.observe({ type: 'resource', buffered: true });
                    }
                } catch (e) {}

                // SPA-переходы по каталогу/фильмам
                try {
                    ['pushState', 'replaceState'].forEach(fn => {
                        const orig = history[fn];
                        if (typeof orig !== 'function') return;
                        history[fn] = function () {
                            const res = orig.apply(this, arguments);
                            try { banner(); schedulePublish(30); } catch (e) {}
                            return res;
                        };
                    });
                } catch (e) {}
                window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
                window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

                // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
                ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
                    document.addEventListener(ev, e => {
                        if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
                    }, true);
                });
                document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
                window.addEventListener('load', () => schedulePublish(20), true);
                try {
                    const mo = new MutationObserver(muts => {
                        let hit = false;
                        for (const m of muts) {
                            if (m.type === 'attributes') {
                                const t = m.target;
                                if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                            } else {
                                for (const n of m.addedNodes) {
                                    if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) schedulePublish(20);
                    });
                        const root = document.documentElement || document;
                        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
                } catch (e) {}
            }

            if (!window.location.href.includes('/player')) {
                installParserHooks();
                banner();
                publishBest(false);
                let pollDelay = 400;
                const poll = () => {
                    const url = publishBest(false);
                    pollDelay = url ? 1200 : 400;
                    setTimeout(poll, pollDelay);
                };
                setTimeout(poll, pollDelay);
                setInterval(banner, 1500);
            } else {
                if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
                else render();
            }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

        window.addEventListener('zona-exit-fs', () => {
            if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
            else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
        });

            function initAutoHideUI() {
                const uiLayer = document.getElementById('ui-layer');
                if (!uiLayer) return;

                function showUI() {
                    clearTimeout(uiTimer);
                    uiTimer = setTimeout(hideUI, 5000);

                    if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
                    isUiVisible = true;

                    uiLayer.style.setProperty('opacity', '1', 'important');
                    uiLayer.style.setProperty('pointer-events', 'auto', 'important');
                }

                function hideUI() {
                    isUiVisible = false;
                    uiLayer.style.setProperty('opacity', '0', 'important');
                    uiLayer.style.setProperty('pointer-events', 'none', 'important');
                }

                document.addEventListener('mousemove', showUI, { passive: true });
                document.addEventListener('touchstart', showUI, { passive: true });
                document.addEventListener('keydown', showUI, { passive: true });

                showUI();
            }

            // =====================================================================
            // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
            // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
            // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
            // =====================================================================
            function toAbsUrl(raw) {
                if (!raw || typeof raw !== 'string') return null;
                const s = raw.trim();
                if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
                try {
                    const u = new URL(s, location.href);
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
                    return u.href;
                } catch (e) {
                    return null;
                }
            }

            function looksLikeVideoUrl(url) {
                if (!url) return false;
                let u;
                try { u = new URL(url); } catch (e) { return false; }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
                const p = u.pathname.toLowerCase();
                // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
                // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
                // «Видео в поддерживаемом формате и MIME-типе не найдено».
                if (/\.(mp4|m4v|webm)$/.test(p)) return true;
                if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
                    !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
                return false;
            }

            function scoreVideoUrl(url, el) {
                let score = 0;
                try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
                if (/vibio\./i.test(url)) score += 80;
                if (el) {
                    try {
                        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                        if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                        if (typeof el.duration === 'number' && isFinite(el.duration)) {
                            if (el.duration > 60) score += 200;
                            else if (el.duration > 5) score += 80;
                        }
                        if (el.muted || el.loop) score -= 80;
                        if (!el.paused && !el.ended) score += 180;
                        if (el.currentSrc && el.currentSrc === url) score += 30;
                    } catch (e) {}
                }
                return score;
            }

            const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

            function noteNetworkUrl(raw) {
                const abs = toAbsUrl(raw);
                if (!abs || !looksLikeVideoUrl(abs)) return;
                // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
                if (networkUrls.has(abs)) return;
                networkUrls.set(abs, Date.now());
                while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
                schedulePublish(30);
            }

            function collectVideoCandidates() {
                const map = new Map(); // url -> { score, ts, order }
                let order = 0;
                const add = (raw, el, extra, ts) => {
                    const abs = toAbsUrl(raw);
                    if (!abs || !looksLikeVideoUrl(abs)) return;
                    const sc = scoreVideoUrl(abs, el) + (extra || 0);
                    if (sc < 0) return;
                    const stamp = ts || Date.now();
                    const ord = ++order;
                    const prev = map.get(abs);
                    if (!prev || prev.score < sc ||
                        (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                        map.set(abs, { score: sc, ts: stamp, order: ord });
                        }
                };
                try {
                    document.querySelectorAll('video').forEach(v => {
                        add(v.currentSrc, v);
                        add(v.src, v);
                        add(v.getAttribute('src'), v);
                        v.querySelectorAll('source').forEach(s => {
                            add(s.src, v);
                            add(s.getAttribute('src'), v);
                        });
                        ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
                    });
                    document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                        add(el.getAttribute('src'), null);
                        add(el.getAttribute('data-video'), null);
                        add(el.getAttribute('data-video-src'), null);
                    });
                    document.querySelectorAll('a[href]').forEach(a => {
                        const h = a.getAttribute('href');
                        if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
                    });
                        try {
                            performance.getEntriesByType('resource').forEach(en => {
                                if (en && en.name && looksLikeVideoUrl(en.name)) {
                                    const knownTs = networkUrls.get(en.name);
                                    add(en.name, null, 10, knownTs || Date.now());
                                }
                            });
                        } catch (e) {}
                } catch (e) {}
                networkUrls.forEach((ts, url) => {
                    const age = Date.now() - ts;
                    const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
                    add(url, null, bonus, ts);
                });
                const sorted = [];
                map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
                sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
                if (!sorted.length) return null;
                const best = sorted[0];
                best.list = sorted.slice(0, 5).map(x => x.url);
                return best;
            }

            // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
            function canonicalPath(url) {
                try {
                    const u = new URL(url, location.href);
                    let parts = u.pathname.split('/').filter(Boolean);
                    if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
                    return '/' + parts.join('/');
                } catch (e) {
                    return '';
                }
            }

            function hashStr(s) {
                let h = 5381;
                for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
                return (h >>> 0).toString(36);
            }

            function parseEpisodesFromDoc(doc) {
                const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
                return list.map(el => {
                    const id = String(el.getAttribute('data-id') || '').trim();
                    const ep = parseInt(el.getAttribute('data-episode') || '', 10);
                    const nameEl = el.querySelector('.entity-episode-name');
                    let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
                    title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
                    return { episode: ep, id: id, title: title };
                }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
            }

            function parseSeasonsFromDoc(doc) {
                const seen = new Map();
                Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
                    const href = a.getAttribute('href') || '';
                    let num = parseInt((a.textContent || '').trim(), 10);
                    if (!isFinite(num)) {
                        const m = href.match(/season-(\d+)/);
                        num = m ? parseInt(m[1], 10) : NaN;
                    }
                    if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
                });
                return Array.from(seen.values()).sort((a, b) => a.season - b.season);
            }

            function episodeIdFromUrl(url) {
                try {
                    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
                    const outIdx = parts.findIndex(p => /^output\./i.test(p));
                    if (outIdx > 0) {
                        for (let i = outIdx - 1; i >= 0; i--) {
                            if (/^\d+$/.test(parts[i])) return parts[i];
                        }
                    }
                } catch (e) {}
                return '';
            }

            // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
            // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
            // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
            function makeSignedClientTime(dateMs) {
                const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
                const sec = Math.floor(ms / 1000);
                const str = String(sec) + navigator.userAgent + 'YxY4EQ';
                let hash = 0;
                for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
                const checksum = Math.abs(hash) % 1000;
                const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
                return (sec * 1000 + checksum) + '.' + frac;
            }

            function collectSeriesInfo(videoUrl) {
                const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
                if (!m) return null;
                const episodes = parseEpisodesFromDoc(document);
                if (!episodes.length) return null;
                const slug = decodeURIComponent(m[1]);
                const seasons = parseSeasonsFromDoc(document);
                const selSeason = document.querySelector('.js-entity-season.is-selected');
                const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
                const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
                const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
                let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
                if (!isFinite(season) || season < 1) season = 1;

                const vidId = episodeIdFromUrl(videoUrl || '');
                let curEp = episodes.find(e => e.id === vidId);
                if (!curEp) {
                    const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
                    const selEl = selWrap && selWrap.closest('.entity-episode-link');
                    const selId = selEl && selEl.getAttribute('data-id');
                    if (selId) curEp = episodes.find(e => e.id === selId);
                }
                const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
                let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
                if (!isFinite(episode)) episode = 1;

                const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
                if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
                seasonList.sort((a, b) => a.season - b.season);

                return {
                    slug: slug,
                    baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
 season: season,
 episode: episode,
 episodeId: vidId || (curEp ? curEp.id : ''),
 episodeTitle: curEp ? curEp.title : '',
 episodes: episodes,
 seasons: seasonList
                };
            }

            function isWatchPage() {
                const path = window.location.pathname.split('/').filter(Boolean);
                if (/filter|search/.test(window.location.href)) return false;
                if (path.length === 2) return true;
                // Страница конкретного сезона сериала: /tvseries/<name>/season-N
                if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
                return false;
            }

            function parseStoredPayload(raw) {
                if (!raw) return null;
                try {
                    const o = JSON.parse(raw);
                    if (o && typeof o === 'object') {
                        return {
                            url: o.url ? String(o.url) : '',
 pageUrl: o.pageUrl ? String(o.pageUrl) : '',
 ts: Number(o.ts) || 0,
 pending: !!o.pending,
 urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
 series: (o.series && typeof o.series === 'object') ? o.series : null
                        };
                    }
                } catch (e) {}
                return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
            }

            let lastPublished = '';
            let writeChain = Promise.resolve();

            function persistCurrent(url, ts, pending, urls, series) {
                const stamp = ts || Date.now();
                const data = { url: url || '', pageUrl: location.href, ts: stamp };
                if (!url || pending) data.pending = true;
                if (urls && urls.length) data.urls = urls;
                if (series) data.series = series;
                const payload = JSON.stringify(data);
                // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
                writeChain = writeChain.then(async () => {
                    try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
                    try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
                }).catch(() => {});
                return writeChain;
            }

            let publishTimer = null;

            function schedulePublish(delay) {
                if (publishTimer !== null) return;
                publishTimer = setTimeout(() => {
                    publishTimer = null;
                    publishBest(false);
                }, Math.max(0, delay || 0));
            }

            function publishBest(force) {
                if (window.location.href.includes('/player')) return null;
                if (!isWatchPage()) return null;
                const best = collectVideoCandidates();
                if (!best) return null;
                if (force || best.url !== lastPublished) {
                    lastPublished = best.url;
                    persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
                }
                return best.url;
            }

            function banner() {
                if (window.location.href.includes('/player')) return;
                if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
                if (!document.body || document.getElementById('zona-plus-banner')) return;
                const b = document.createElement('button');
                b.id = 'zona-plus-banner';
                Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
                b.innerText = 'OPEN VIDEO';
                b.onclick = async () => {
                    const clickTs = Date.now();
                    const best = collectVideoCandidates();
                    const url = best && best.url ? best.url : '';
                    if (url) {
                        lastPublished = url;
                        await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
                    } else {
                        // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                        // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                        lastPublished = '';
                        await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
                    }
                    GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
                };
                document.body.appendChild(b);
            }

            function minTsFromHash() {
                const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
                return m ? Number(m[1]) : 0;
            }

            async function render() {
                if (!window.location.href.includes('/player')) return;
                const minTs = minTsFromHash();
                const rawCurrent = await GM.getValue(STORE_CURRENT, '');
                const payload = parseStoredPayload(rawCurrent);
                let videoSrc = '';
                if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
                    videoSrc = payload.url;
                }
                if (!videoSrc && !payload) {
                    // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
                    const last = await GM.getValue(STORE_LAST, '');
                    if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
                }
                if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
                if (document.getElementById('app-root')) return;

                // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
                while (document.body.firstChild) {
                    document.body.removeChild(document.body.firstChild);
                }

                const style = document.createElement('style');
                style.textContent = `
                body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
                #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
                #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
                video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
                video:focus { outline: none; }
                .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
                .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
                .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
                .zona-popup.is-visible { opacity: 1; }
                `;
                document.head.appendChild(style);

                const appRoot = document.createElement('div');
                appRoot.id = 'app-root';
                appRoot.innerHTML = `
                <div class="ui" id="ui-layer">
                <div class="btn" id="p-btn">PLAY</div>
                <div class="btn" id="f-btn">FULL</div>
                <div class="btn" id="next-btn" style="display:none;"></div>
                </div>
                <div id="zoom-layer"></div>
                `;
                document.body.appendChild(appRoot);

                const zoomLayer = document.getElementById('zoom-layer');
                const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
                const nextBtn = document.getElementById('next-btn');
                        if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

        const v = document.createElement('video');
        v.id = 'v';
        v.playsInline = true;
        v.controls = true;
        v.tabIndex = 0;

        let currentSrc = videoSrc;
        let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
        let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
            ? payload.urls.filter(u => looksLikeVideoUrl(u))
            : [];
        const failedSrcs = new Set();
        let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
        let pendingRestoreTime = null; // null — взять сохранённую позицию
        let pendingResumePlay = false;

        function loadNewSource(url, opts) {
            if (!url || url === currentSrc) return;
            const oldCanon = canonicalPath(currentSrc);
            const newCanon = canonicalPath(url);
            const sameItem = !!oldCanon && oldCanon === newCanon;
            const wasPlaying = !v.paused && !v.ended;
            const prevTime = v.currentTime || 0;

            currentSrc = url;
            saveKey = 'z_pos_' + hashStr(newCanon || url);
            if (sameItem) {
                // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                pendingRestoreTime = prevTime;
                pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
            } else {
                pendingRestoreTime = null;
                pendingResumePlay = !!(opts && opts.autoplay);
            }
            try { v.src = url; } catch (e) {}
            p.innerText = 'PLAY';
        }

        v.addEventListener('loadedmetadata', () => {
            let t = pendingRestoreTime;
            pendingRestoreTime = null;
            if (t === null) {
                const saved = localStorage.getItem(saveKey);
                if (saved) t = parseFloat(saved);
            }
            if (t !== null && isFinite(t) && t > 1) {
                try {
                    const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                    v.currentTime = Math.min(t, maxT);
                } catch (e) {}
            }
            if (pendingResumePlay) {
                pendingResumePlay = false;
                const pr = v.play();
                if (pr && pr.catch) pr.catch(() => {});
            }
        });

        v.addEventListener('timeupdate', () => {
            if (currentSrc && v.currentTime > 1) {
                try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
            }
        });
        v.addEventListener('play', () => { p.innerText = 'STOP'; });
        v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
        v.addEventListener('error', () => {
            if (!v.getAttribute('src')) return;
            if (currentSrc) failedSrcs.add(currentSrc);
            const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
            if (next) { loadNewSource(next); return; }
            // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
            // и ждём следующую актуальную ссылку из хранилища
            try { v.removeAttribute('src'); v.load(); } catch (e) {}
            p.innerText = 'PLAY';
        });

        setTimeout(() => { if (v) v.focus(); }, 200);

        p.onclick = () => { v.paused ? v.play() : v.pause(); };

        f.onclick = () => {
            const el = document.documentElement;
            if (!document.fullscreenElement && !document.mozFullScreenElement) {
                if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
            } else {
                if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
            }
            setTimeout(() => v.focus(), 80);
        };

        let popupTimer = null;
        function showPlayerPopup(text) {
            let el = document.getElementById('zona-popup');
            if (!el) {
                el = document.createElement('div');
                el.id = 'zona-popup';
                el.className = 'zona-popup';
                document.body.appendChild(el);
            }
            el.textContent = text;
            el.classList.add('is-visible');
            clearTimeout(popupTimer);
            popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
        }

        function updateNextButton() {
            if (!nextBtn) return;
            nextBtn.style.display = seriesInfo ? 'flex' : 'none';
            nextBtn.title = seriesInfo ? 'Следующая серия' : '';
        }

        async function resolveNextEpisode() {
            if (!seriesInfo) return null;
            const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
            const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
            const curEpNum = Number(seriesInfo.episode) || 0;
            let idx = eps.findIndex(e => String(e.id) === curId);
            if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
            let next = null;
            if (idx >= 0) {
                if (idx + 1 < eps.length) next = eps[idx + 1];
            } else {
                next = eps.find(e => Number(e.episode) > curEpNum) || null;
            }
            if (next) {
                return {
                    season: Number(seriesInfo.season) || 1,
                    episode: Number(next.episode),
                    id: String(next.id),
                    title: next.title || '',
                    episodes: eps
                };
            }
            // Последняя серия сезона — ищем первый эпизод следующего сезона
            const curSeason = Number(seriesInfo.season) || 1;
            const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
            const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                .sort((a, b) => Number(a.season) - Number(b.season))[0];
            if (!nextSeason) return null;
            const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
            const res = await fetch(href, { credentials: 'same-origin' });
            if (!res.ok) throw new Error('season HTTP ' + res.status);
            const html = await res.text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const nextEps = parseEpisodesFromDoc(doc);
            if (!nextEps.length) return null;
            const first = nextEps[0];
            return {
                season: Number(nextSeason.season),
                episode: Number(first.episode),
                id: String(first.id),
                title: first.title || '',
                episodes: nextEps
            };
        }

        async function fetchEpisodeVideoUrl(id) {
            let lastErr = null;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const head = await fetch('/ajax/video', {
                        method: 'HEAD',
                        credentials: 'same-origin',
                        cache: 'no-store',
                        headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                    });
                    const dateHdr = head.headers.get('date');
                    const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                    const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                    const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                        credentials: 'same-origin',
                        cache: 'no-store',
                        headers: {
                            'X-Requested-With': 'XMLHttpRequest',
                            'Accept': 'application/json, text/javascript, */*; q=0.01'
                        }
                    });
                    if (!res.ok) throw new Error('video HTTP ' + res.status);
                    const data = await res.json();
                    const url = data && data.url ? String(data.url) : '';
                    if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                    return url;
                } catch (e) {
                    lastErr = e;
                    await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                }
            }
            throw lastErr || new Error('video fetch failed');
        }

        function persistPlayerEpisode(url, series) {
            try {
                const payload = JSON.stringify({
                    url: url,
                    pageUrl: (series && series.baseUrl) || location.href,
                    ts: Date.now(),
                    urls: [url],
                    series: series || null
                });
                if (typeof GM.setValue === 'function') {
                    try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                    try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                }
            } catch (e) {}
        }

        let switchingEpisode = false;
        async function goToNextEpisode() {
            if (switchingEpisode || !seriesInfo) return;
            switchingEpisode = true;
            try {
                const next = await resolveNextEpisode();
                if (!next) {
                    showPlayerPopup('Больше серий нет');
                    return;
                }
                const nextUrl = await fetchEpisodeVideoUrl(next.id);
                seriesInfo = Object.assign({}, seriesInfo, {
                    season: next.season,
                    episode: next.episode,
                    episodeId: next.id,
                    episodeTitle: next.title || '',
                    episodes: next.episodes || seriesInfo.episodes
                });
                candidateList = [nextUrl];
                failedSrcs.clear();
                loadNewSource(nextUrl, { autoplay: true });
                updateNextButton();
                persistPlayerEpisode(nextUrl, seriesInfo);
            } catch (e) {
                showPlayerPopup('Не удалось переключить серию');
            } finally {
                switchingEpisode = false;
            }
        }

        if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
        updateNextButton();

        v.addEventListener('ended', () => {
            p.innerText = 'PLAY';
            if (seriesInfo) goToNextEpisode();
        });

        // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
        function applyLiveValue(raw) {
            if (!raw) return;
            const p = parseStoredPayload(raw);
            if (!p) return;
            if (minTs && (!p.ts || p.ts < minTs)) return;
            if (p.series) {
                seriesInfo = p.series;
                updateNextButton();
            }
            if (!p.url) return;
            if (!looksLikeVideoUrl(p.url)) return;
            if (p.urls.length) {
                candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
            }
            if (p.url !== currentSrc) loadNewSource(p.url);
        }

        try {
            if (typeof GM_addValueChangeListener === 'function') {
                GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                    if (!remote) return;
                    applyLiveValue(newValue);
                });
            }
        } catch (e) {}

        // Резервное отслеживание (если слушатель недоступен)
        let lastPolled = rawCurrent || '';
        setInterval(async () => {
            try {
                const raw = await GM.getValue(STORE_CURRENT, '');
                if (raw && raw !== lastPolled) {
                    lastPolled = raw;
                    applyLiveValue(raw);
                }
            } catch (e) {}
        }, 1500);

        v.src = videoSrc;
        zoomLayer.appendChild(v);

        initAutoHideUI();
    }

    function installParserHooks() {
        // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
        try {
            const origFetch = window.fetch;
            if (typeof origFetch === 'function') {
                window.fetch = function (input, init) {
                    try {
                        const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                        if (u) noteNetworkUrl(u);
                    } catch (e) {}
                    return origFetch.apply(this, arguments);
                };
            }
        } catch (e) {}
        try {
            const origOpen = XMLHttpRequest.prototype.open;
            XMLHttpRequest.prototype.open = function (method, url) {
                try { noteNetworkUrl(String(url)); } catch (e) {}
                return origOpen.apply(this, arguments);
            };
        } catch (e) {}
        try {
            if (typeof PerformanceObserver === 'function') {
                const po = new PerformanceObserver(list => {
                    try {
                        list.getEntries().forEach(en => {
                            if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                        });
                    } catch (e) {}
                });
                po.observe({ type: 'resource', buffered: true });
            }
        } catch (e) {}

        // SPA-переходы по каталогу/фильмам
        try {
            ['pushState', 'replaceState'].forEach(fn => {
                const orig = history[fn];
                if (typeof orig !== 'function') return;
                history[fn] = function () {
                    const res = orig.apply(this, arguments);
                    try { banner(); schedulePublish(30); } catch (e) {}
                    return res;
                };
            });
        } catch (e) {}
        window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
        window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

        // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
        ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
            document.addEventListener(ev, e => {
                if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
            }, true);
        });
        document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
        window.addEventListener('load', () => schedulePublish(20), true);
        try {
            const mo = new MutationObserver(muts => {
                let hit = false;
                for (const m of muts) {
                    if (m.type === 'attributes') {
                        const t = m.target;
                        if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                    } else {
                        for (const n of m.addedNodes) {
                            if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                        }
                    }
                    if (hit) break;
                }
                if (hit) schedulePublish(20);
            });
            const root = document.documentElement || document;
            mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
        } catch (e) {}
    }

    if (!window.location.href.includes('/player')) {
        installParserHooks();
        banner();
        publishBest(false);
        let pollDelay = 400;
        const poll = () => {
            const url = publishBest(false);
            pollDelay = url ? 1200 : 400;
            setTimeout(poll, pollDelay);
        };
        setTimeout(poll, pollDelay);
        setInterval(banner, 1500);
    } else {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
        else render();
    }
})();
// ==UserScript==
// @name         Zona Plus - 1. Плеер и Интерфейс (Modular + AutoHide)
// @namespace    http://tampermonkey.net
// @version      3.4
// @description  Плеер Zona Plus: интерфейс, быстрый перехват видеоссылок, защита от старых/неподдерживаемых ссылок, актуальные токены и автопереход на следующую серию/сезон (звук — отдельным скриптом)
// @match        https://*.zona.plus/*
// @grant        GM.openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_addValueChangeListener
// @run-at       document-start
// ==/UserScript==
// @supportURL   https://github.com/artetk/playerzoom/
// @updateURL    https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js
// @downloadURL  https://github.com/artetk/playerzoom/raw/refs/heads/main/zona-interface.user.js


(function () {
    'use strict';
    const SITE_DOMAIN = 'w140.zona.plus';
    const PLAYER_URL = `https://${SITE_DOMAIN}/player`;

    const STORE_CURRENT = 'zona-live-video'; // JSON {url, pageUrl, ts} — актуальная ссылка с токеном
    const STORE_LAST = 'last-video-src';     // совместимость с прежними версиями

    let uiTimer = null;
    let isUiVisible = true; // Флаг текущего состояния UI для оптимизации mousemove

    if (!sessionStorage.getItem('zona_init')) {
        Object.keys(localStorage).forEach(k => k.startsWith('z_pos_') && localStorage.removeItem(k));
        sessionStorage.setItem('zona_init', '1');
    }

    window.addEventListener('zona-apply-zoom', e => {
        const target = document.getElementById('zoom-layer') || document.querySelector('video');
        if (target) {
            target.style.setProperty('transition', 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
            target.style.setProperty('transform', `scale(${e.detail.scale})`, 'important');
            target.style.setProperty('transform-origin', 'center center', 'important');
        }
    });

    window.addEventListener('zona-enter-fs', () => {
        const fBtn = document.getElementById('f-btn');
        if (fBtn) fBtn.click();
    });

    window.addEventListener('zona-exit-fs', () => {
        if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
        else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
    });

    function initAutoHideUI() {
        const uiLayer = document.getElementById('ui-layer');
        if (!uiLayer) return;

        function showUI() {
            clearTimeout(uiTimer);
            uiTimer = setTimeout(hideUI, 5000);

            if (isUiVisible) return; // Оптимизация: если UI уже виден, не дергаем DOM стили
            isUiVisible = true;

            uiLayer.style.setProperty('opacity', '1', 'important');
            uiLayer.style.setProperty('pointer-events', 'auto', 'important');
        }

        function hideUI() {
            isUiVisible = false;
            uiLayer.style.setProperty('opacity', '0', 'important');
            uiLayer.style.setProperty('pointer-events', 'none', 'important');
        }

        document.addEventListener('mousemove', showUI, { passive: true });
        document.addEventListener('touchstart', showUI, { passive: true });
        document.addEventListener('keydown', showUI, { passive: true });

        showUI();
    }

    // =====================================================================
    // ПЕРЕХВАТ ВИДЕОССЫЛОК НА СТРАНИЦАХ КАТАЛОГА / ФИЛЬМА
    // Ищем лучшего кандидата среди <video>/<source>/атрибутов/ресурсов,
    // не ограничиваясь первым <video> (на странице бывают превью/трейлеры).
    // =====================================================================
    function toAbsUrl(raw) {
        if (!raw || typeof raw !== 'string') return null;
        const s = raw.trim();
        if (!s || s.startsWith('blob:') || s.startsWith('data:')) return null;
        try {
            const u = new URL(s, location.href);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
            return u.href;
        } catch (e) {
            return null;
        }
    }

    function looksLikeVideoUrl(url) {
        if (!url) return false;
        let u;
        try { u = new URL(url); } catch (e) { return false; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const p = u.pathname.toLowerCase();
        // Только контейнеры/форматы, которые нативный <video> в Chromium реально проигрывает.
        // m3u8/ts/mkv/avi и любые не-медиа пути (API, картинки) отсекаем — иначе плеер показывал
        // «Видео в поддерживаемом формате и MIME-типе не найдено».
        if (/\.(mp4|m4v|webm)$/.test(p)) return true;
        if (/(^|\.)vibio\.(tv|com)$/i.test(u.hostname) && /\/output\./.test(p) &&
            !/\.(jpe?g|png|webp|gif|svg|ico|css|js|json|html?|xml|txt|woff2?|map)$/.test(p)) return true;
        return false;
    }

    function scoreVideoUrl(url, el) {
        let score = 0;
        try { const p = new URL(url).pathname.toLowerCase(); if (/\.(mp4|m4v|webm)$/.test(p) || /\/output\./.test(p)) score += 120; } catch (e) {}
        if (/vibio\./i.test(url)) score += 80;
        if (el) {
            try {
                const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                if (r) score += Math.min(300, Math.round((r.width * r.height) / 1000));
                if (typeof el.duration === 'number' && isFinite(el.duration)) {
                    if (el.duration > 60) score += 200;
                    else if (el.duration > 5) score += 80;
                }
                if (el.muted || el.loop) score -= 80;
                if (!el.paused && !el.ended) score += 180;
                if (el.currentSrc && el.currentSrc === url) score += 30;
            } catch (e) {}
        }
        return score;
    }

    const networkUrls = new Map(); // url -> время фиксации (мс), свежие в конце

    function noteNetworkUrl(raw) {
        const abs = toAbsUrl(raw);
        if (!abs || !looksLikeVideoUrl(abs)) return;
        // Повторный запрос/завершение загрузки уже известной ссылки не должен делать её «свежее» новой
        if (networkUrls.has(abs)) return;
        networkUrls.set(abs, Date.now());
        while (networkUrls.size > 120) networkUrls.delete(networkUrls.keys().next().value);
        schedulePublish(30);
    }

    function collectVideoCandidates() {
        const map = new Map(); // url -> { score, ts, order }
        let order = 0;
        const add = (raw, el, extra, ts) => {
            const abs = toAbsUrl(raw);
            if (!abs || !looksLikeVideoUrl(abs)) return;
            const sc = scoreVideoUrl(abs, el) + (extra || 0);
            if (sc < 0) return;
            const stamp = ts || Date.now();
            const ord = ++order;
            const prev = map.get(abs);
            if (!prev || prev.score < sc ||
                (prev.score === sc && (prev.ts < stamp || (prev.ts === stamp && prev.order < ord)))) {
                map.set(abs, { score: sc, ts: stamp, order: ord });
            }
        };
        try {
            document.querySelectorAll('video').forEach(v => {
                add(v.currentSrc, v);
                add(v.src, v);
                add(v.getAttribute('src'), v);
                v.querySelectorAll('source').forEach(s => {
                    add(s.src, v);
                    add(s.getAttribute('src'), v);
                });
                ['data-src', 'data-video', 'data-video-src', 'data-url'].forEach(a => add(v.getAttribute(a), v));
            });
            document.querySelectorAll('video source[src], source[src], [data-video], [data-video-src]').forEach(el => {
                add(el.getAttribute('src'), null);
                add(el.getAttribute('data-video'), null);
                add(el.getAttribute('data-video-src'), null);
            });
            document.querySelectorAll('a[href]').forEach(a => {
                const h = a.getAttribute('href');
                if (h && /vibio\.|\.(mp4|m4v|webm)(\?|$)/i.test(h)) add(h, null);
            });
            try {
                performance.getEntriesByType('resource').forEach(en => {
                    if (en && en.name && looksLikeVideoUrl(en.name)) {
                        const knownTs = networkUrls.get(en.name);
                        add(en.name, null, 10, knownTs || Date.now());
                    }
                });
            } catch (e) {}
        } catch (e) {}
        networkUrls.forEach((ts, url) => {
            const age = Date.now() - ts;
            const bonus = age < 5000 ? 60 : age < 30000 ? 35 : 15;
            add(url, null, bonus, ts);
        });
        const sorted = [];
        map.forEach((info, url) => sorted.push({ url: url, score: info.score, ts: info.ts, order: info.order }));
        sorted.sort((a, b) => b.score - a.score || b.ts - a.ts || b.order - a.order);
        if (!sorted.length) return null;
        const best = sorted[0];
        best.list = sorted.slice(0, 5).map(x => x.url);
        return best;
    }

    // Каноническая часть пути: отбрасываем хост-зеркало (dl1…dlN) и сегмент-токен (hex ≥16)
    function canonicalPath(url) {
        try {
            const u = new URL(url, location.href);
            let parts = u.pathname.split('/').filter(Boolean);
            if (parts.length && /^[0-9a-f]{16,}$/i.test(parts[0])) parts = parts.slice(1);
            return '/' + parts.join('/');
        } catch (e) {
            return '';
        }
    }

    function hashStr(s) {
        let h = 5381;
        for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
        return (h >>> 0).toString(36);
    }

    function parseEpisodesFromDoc(doc) {
        const list = Array.from(doc.querySelectorAll('.js-episodes .entity-episode-link'));
        return list.map(el => {
            const id = String(el.getAttribute('data-id') || '').trim();
            const ep = parseInt(el.getAttribute('data-episode') || '', 10);
            const nameEl = el.querySelector('.entity-episode-name');
            let title = (nameEl ? nameEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
            title = title.replace(/^\d+\s*[—–-]\s*/, '').trim();
            return { episode: ep, id: id, title: title };
        }).filter(e => e.id && isFinite(e.episode)).sort((a, b) => a.episode - b.episode);
    }

    function parseSeasonsFromDoc(doc) {
        const seen = new Map();
        Array.from(doc.querySelectorAll('.js-entity-season')).forEach(a => {
            const href = a.getAttribute('href') || '';
            let num = parseInt((a.textContent || '').trim(), 10);
            if (!isFinite(num)) {
                const m = href.match(/season-(\d+)/);
                num = m ? parseInt(m[1], 10) : NaN;
            }
            if (isFinite(num) && href && !seen.has(num)) seen.set(num, { season: num, href: href });
        });
        return Array.from(seen.values()).sort((a, b) => a.season - b.season);
    }

    function episodeIdFromUrl(url) {
        try {
            const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
            const outIdx = parts.findIndex(p => /^output\./i.test(p));
            if (outIdx > 0) {
                for (let i = outIdx - 1; i >= 0; i--) {
                    if (/^\d+$/.test(parts[i])) return parts[i];
                }
            }
        } catch (e) {}
        return '';
    }

    // Подпись client_time для /ajax/video: сайт берёт секунды из заголовка Date ответа HEAD
    // и добавляет к ним трёхзначную контрольную сумму от времени, User-Agent и константы.
    // Без корректного client_time сервер отдаёт ссылку на заглушку (короткий ролик ~539 КБ).
    function makeSignedClientTime(dateMs) {
        const ms = isFinite(Number(dateMs)) ? Number(dateMs) : Date.now();
        const sec = Math.floor(ms / 1000);
        const str = String(sec) + navigator.userAgent + 'YxY4EQ';
        let hash = 0;
        for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) << 0;
        const checksum = Math.abs(hash) % 1000;
        const frac = String(3 ^ (999 - checksum)).padStart(3, '0');
        return (sec * 1000 + checksum) + '.' + frac;
    }

    function collectSeriesInfo(videoUrl) {
        const m = window.location.pathname.match(/^\/tvseries\/([^\/]+)(?:\/season-(\d+))?\/?$/i);
        if (!m) return null;
        const episodes = parseEpisodesFromDoc(document);
        if (!episodes.length) return null;
        const slug = decodeURIComponent(m[1]);
        const seasons = parseSeasonsFromDoc(document);
        const selSeason = document.querySelector('.js-entity-season.is-selected');
        const playSeasonEl = document.querySelector('.entity-play-btn .js-currentSeason');
        const selNum = parseInt(((selSeason && selSeason.textContent) || '').trim(), 10);
        const playNum = parseInt(((playSeasonEl && playSeasonEl.textContent) || '').trim(), 10);
        let season = m[2] ? Number(m[2]) : (isFinite(selNum) ? selNum : (isFinite(playNum) ? playNum : 1));
        if (!isFinite(season) || season < 1) season = 1;

        const vidId = episodeIdFromUrl(videoUrl || '');
        let curEp = episodes.find(e => e.id === vidId);
        if (!curEp) {
            const selWrap = document.querySelector('.js-episodes .entity-episode-img-wrap.is-selected');
            const selEl = selWrap && selWrap.closest('.entity-episode-link');
            const selId = selEl && selEl.getAttribute('data-id');
            if (selId) curEp = episodes.find(e => e.id === selId);
        }
        const curEpEl = document.querySelector('.entity-play-btn .js-currentEpisode');
        let episode = curEp ? curEp.episode : parseInt(((curEpEl && curEpEl.textContent) || '').trim(), 10);
        if (!isFinite(episode)) episode = 1;

        const seasonList = seasons.length ? seasons : [{ season: season, href: `/tvseries/${slug}/season-${season}` }];
        if (!seasonList.some(s => s.season === season)) seasonList.push({ season: season, href: `/tvseries/${slug}/season-${season}` });
        seasonList.sort((a, b) => a.season - b.season);

        return {
            slug: slug,
            baseUrl: `${location.origin}/tvseries/${encodeURIComponent(slug)}`,
            season: season,
            episode: episode,
            episodeId: vidId || (curEp ? curEp.id : ''),
            episodeTitle: curEp ? curEp.title : '',
            episodes: episodes,
            seasons: seasonList
        };
    }

    function isWatchPage() {
        const path = window.location.pathname.split('/').filter(Boolean);
        if (/filter|search/.test(window.location.href)) return false;
        if (path.length === 2) return true;
        // Страница конкретного сезона сериала: /tvseries/<name>/season-N
        if (path.length === 3 && path[0] === 'tvseries' && /^season-\d+$/i.test(path[2])) return true;
        return false;
    }

    function parseStoredPayload(raw) {
        if (!raw) return null;
        try {
            const o = JSON.parse(raw);
            if (o && typeof o === 'object') {
                return {
                    url: o.url ? String(o.url) : '',
                    pageUrl: o.pageUrl ? String(o.pageUrl) : '',
                    ts: Number(o.ts) || 0,
                    pending: !!o.pending,
                    urls: Array.isArray(o.urls) ? o.urls.map(String) : [],
                    series: (o.series && typeof o.series === 'object') ? o.series : null
                };
            }
        } catch (e) {}
        return { url: String(raw), pageUrl: '', ts: 0, pending: false, urls: [], series: null };
    }

    let lastPublished = '';
    let writeChain = Promise.resolve();

    function persistCurrent(url, ts, pending, urls, series) {
        const stamp = ts || Date.now();
        const data = { url: url || '', pageUrl: location.href, ts: stamp };
        if (!url || pending) data.pending = true;
        if (urls && urls.length) data.urls = urls;
        if (series) data.series = series;
        const payload = JSON.stringify(data);
        // Очередь записи: быстрые обновления токена не должны прийти в хранилище в обратном порядке
        writeChain = writeChain.then(async () => {
            try { await GM.setValue(STORE_CURRENT, payload); } catch (e) {}
            try { await GM.setValue(STORE_LAST, url || ''); } catch (e) {}
        }).catch(() => {});
        return writeChain;
    }

    let publishTimer = null;

    function schedulePublish(delay) {
        if (publishTimer !== null) return;
        publishTimer = setTimeout(() => {
            publishTimer = null;
            publishBest(false);
        }, Math.max(0, delay || 0));
    }

    function publishBest(force) {
        if (window.location.href.includes('/player')) return null;
        if (!isWatchPage()) return null;
        const best = collectVideoCandidates();
        if (!best) return null;
        if (force || best.url !== lastPublished) {
            lastPublished = best.url;
            persistCurrent(best.url, Date.now(), false, best.list, collectSeriesInfo(best.url));
        }
        return best.url;
    }

    function banner() {
        if (window.location.href.includes('/player')) return;
        if (!isWatchPage()) { document.getElementById('zona-plus-banner')?.remove(); return; }
        if (!document.body || document.getElementById('zona-plus-banner')) return;
        const b = document.createElement('button');
        b.id = 'zona-plus-banner';
        Object.assign(b.style, { position: 'fixed', left: '20px', top: '50%', transform: 'translateY(-50%)', width: '100px', height: '150px', backgroundColor: 'rgba(0,0,0,0.7)', border: '2px solid #fff', borderRadius: '12px', color: '#fff', zIndex: '10000', cursor: 'pointer', fontWeight: 'bold' });
        b.innerText = 'OPEN VIDEO';
        b.onclick = async () => {
            const clickTs = Date.now();
            const best = collectVideoCandidates();
            const url = best && best.url ? best.url : '';
            if (url) {
                lastPublished = url;
                await persistCurrent(url, clickTs, false, best.list, collectSeriesInfo(url));
            } else {
                // Ссылки на этой странице ещё нет: не подставляем ссылку с чужой страницы,
                // а помечаем ожидание. Плеер откроется и сам дождётся свежей ссылки.
                lastPublished = '';
                await persistCurrent('', clickTs, true, [], collectSeriesInfo(''));
            }
            GM.openInTab(`${PLAYER_URL}#t=${clickTs}`, { active: true });
        };
        document.body.appendChild(b);
    }

    function minTsFromHash() {
        const m = String(location.hash || '').match(/[#&?]t=(\d{10,})/);
        return m ? Number(m[1]) : 0;
    }

    async function render() {
        if (!window.location.href.includes('/player')) return;
        const minTs = minTsFromHash();
        const rawCurrent = await GM.getValue(STORE_CURRENT, '');
        const payload = parseStoredPayload(rawCurrent);
        let videoSrc = '';
        if (payload && payload.url && looksLikeVideoUrl(payload.url) && (!minTs || payload.ts >= minTs)) {
            videoSrc = payload.url;
        }
        if (!videoSrc && !payload) {
            // совместимость со старым хранилищем — только если записи STORE_CURRENT ещё нет
            const last = await GM.getValue(STORE_LAST, '');
            if (last && looksLikeVideoUrl(String(last))) videoSrc = String(last);
        }
        if (!videoSrc || !document.body) { setTimeout(render, 300); return; }
        if (document.getElementById('app-root')) return;

        // БЕЗОПАСНАЯ ОЧИСТКА: Удаляем только прямые старые ноды элементов, если они были, не задевая document.body целиком
        while (document.body.firstChild) {
            document.body.removeChild(document.body.firstChild);
        }

        const style = document.createElement('style');
        style.textContent = `
        body, html { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #000; font-family: sans-serif; touch-action: none; }
        #app-root { width: 100vw; height: 100vh; display: flex; justify-content: center; align-items: center; overflow: hidden; position: relative; }
        #zoom-layer { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; transition: transform 0.25s ease; will-change: transform; }
        video { width: 100%; height: 100%; object-fit: contain; pointer-events: auto; }
        video:focus { outline: none; }
        .ui { position: fixed; left: 20px; top: 50%; transform: translateY(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 15px; transition: opacity 0.4s ease-in-out !important; will-change: opacity; }
        .btn { width: 85px; height: 100px; background: rgba(0,0,0,0.6); border: 2px solid #fff; border-radius: 12px; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: bold; cursor: pointer; font-size: 13px; text-align: center; user-select: none; white-space: pre-line; box-sizing: border-box; }
        .zona-popup { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 20000; background: rgba(0,0,0,0.88); color: #fff; border: 2px solid #fff; border-radius: 10px; padding: 12px 20px; font: 15px/1.35 sans-serif; text-align: center; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; max-width: 80vw; box-sizing: border-box; }
        .zona-popup.is-visible { opacity: 1; }
        `;
        document.head.appendChild(style);

        const appRoot = document.createElement('div');
        appRoot.id = 'app-root';
        appRoot.innerHTML = `
        <div class="ui" id="ui-layer">
        <div class="btn" id="p-btn">PLAY</div>
        <div class="btn" id="f-btn">FULL</div>
        <div class="btn" id="next-btn" style="display:none;"></div>
        </div>
        <div id="zoom-layer"></div>
        `;
        document.body.appendChild(appRoot);

        const zoomLayer = document.getElementById('zoom-layer');
        const p = document.getElementById('p-btn'), f = document.getElementById('f-btn');
        const nextBtn = document.getElementById('next-btn');
        if (nextBtn) nextBtn.innerText = 'NEXT\nEP';

        const v = document.createElement('video');
        v.id = 'v';
        v.playsInline = true;
        v.controls = true;
        v.tabIndex = 0;

        let currentSrc = videoSrc;
        let seriesInfo = (payload && payload.series && typeof payload.series === 'object') ? payload.series : null;
        let candidateList = (payload && payload.url === videoSrc && payload.urls && payload.urls.length)
            ? payload.urls.filter(u => looksLikeVideoUrl(u))
            : [];
        const failedSrcs = new Set();
        let saveKey = 'z_pos_' + hashStr(canonicalPath(videoSrc) || videoSrc);
        let pendingRestoreTime = null; // null — взять сохранённую позицию
        let pendingResumePlay = false;

        function loadNewSource(url, opts) {
            if (!url || url === currentSrc) return;
            const oldCanon = canonicalPath(currentSrc);
            const newCanon = canonicalPath(url);
            const sameItem = !!oldCanon && oldCanon === newCanon;
            const wasPlaying = !v.paused && !v.ended;
            const prevTime = v.currentTime || 0;

            currentSrc = url;
            saveKey = 'z_pos_' + hashStr(newCanon || url);
            if (sameItem) {
                // Обновление токена/зеркала того же файла — сохраняем позицию и воспроизведение
                pendingRestoreTime = prevTime;
                pendingResumePlay = wasPlaying || !!(opts && opts.autoplay);
            } else {
                pendingRestoreTime = null;
                pendingResumePlay = !!(opts && opts.autoplay);
            }
            try { v.src = url; } catch (e) {}
            p.innerText = 'PLAY';
        }

        v.addEventListener('loadedmetadata', () => {
            let t = pendingRestoreTime;
            pendingRestoreTime = null;
            if (t === null) {
                const saved = localStorage.getItem(saveKey);
                if (saved) t = parseFloat(saved);
            }
            if (t !== null && isFinite(t) && t > 1) {
                try {
                    const maxT = (isFinite(v.duration) && v.duration > 0) ? Math.max(0, v.duration - 0.1) : t;
                    v.currentTime = Math.min(t, maxT);
                } catch (e) {}
            }
            if (pendingResumePlay) {
                pendingResumePlay = false;
                const pr = v.play();
                if (pr && pr.catch) pr.catch(() => {});
            }
        });

        v.addEventListener('timeupdate', () => {
            if (currentSrc && v.currentTime > 1) {
                try { localStorage.setItem(saveKey, v.currentTime); } catch (e) {}
            }
        });
        v.addEventListener('play', () => { p.innerText = 'STOP'; });
        v.addEventListener('pause', () => { p.innerText = 'PLAY'; });
        v.addEventListener('error', () => {
            if (!v.getAttribute('src')) return;
            if (currentSrc) failedSrcs.add(currentSrc);
            const next = candidateList.find(u => u !== currentSrc && !failedSrcs.has(u));
            if (next) { loadNewSource(next); return; }
            // Битый/неподдерживаемый источник: убираем его, чтобы не висела ошибка MIME,
            // и ждём следующую актуальную ссылку из хранилища
            try { v.removeAttribute('src'); v.load(); } catch (e) {}
            p.innerText = 'PLAY';
        });

        setTimeout(() => { if (v) v.focus(); }, 200);

        p.onclick = () => { v.paused ? v.play() : v.pause(); };

        f.onclick = () => {
            const el = document.documentElement;
            if (!document.fullscreenElement && !document.mozFullScreenElement) {
                if (el.requestFullscreen) { const pr = el.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
            } else {
                if (document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
                else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
            }
            setTimeout(() => v.focus(), 80);
        };

        let popupTimer = null;
        function showPlayerPopup(text) {
            let el = document.getElementById('zona-popup');
            if (!el) {
                el = document.createElement('div');
                el.id = 'zona-popup';
                el.className = 'zona-popup';
                document.body.appendChild(el);
            }
            el.textContent = text;
            el.classList.add('is-visible');
            clearTimeout(popupTimer);
            popupTimer = setTimeout(() => { el.classList.remove('is-visible'); }, 5000);
        }

        function updateNextButton() {
            if (!nextBtn) return;
            nextBtn.style.display = seriesInfo ? 'flex' : 'none';
            nextBtn.title = seriesInfo ? 'Следующая серия' : '';
        }

        async function resolveNextEpisode() {
            if (!seriesInfo) return null;
            const eps = Array.isArray(seriesInfo.episodes) ? seriesInfo.episodes.slice() : [];
            const curId = String(seriesInfo.episodeId || episodeIdFromUrl(currentSrc) || '');
            const curEpNum = Number(seriesInfo.episode) || 0;
            let idx = eps.findIndex(e => String(e.id) === curId);
            if (idx === -1) idx = eps.findIndex(e => Number(e.episode) === curEpNum);
            let next = null;
            if (idx >= 0) {
                if (idx + 1 < eps.length) next = eps[idx + 1];
            } else {
                next = eps.find(e => Number(e.episode) > curEpNum) || null;
            }
            if (next) {
                return {
                    season: Number(seriesInfo.season) || 1,
                    episode: Number(next.episode),
                    id: String(next.id),
                    title: next.title || '',
                    episodes: eps
                };
            }
            // Последняя серия сезона — ищем первый эпизод следующего сезона
            const curSeason = Number(seriesInfo.season) || 1;
            const seasons = Array.isArray(seriesInfo.seasons) ? seriesInfo.seasons.slice() : [];
            const nextSeason = seasons.filter(s => Number(s.season) > curSeason)
                .sort((a, b) => Number(a.season) - Number(b.season))[0];
            if (!nextSeason) return null;
            const href = nextSeason.href || `/tvseries/${encodeURIComponent(seriesInfo.slug || '')}/season-${nextSeason.season}`;
            const res = await fetch(href, { credentials: 'same-origin' });
            if (!res.ok) throw new Error('season HTTP ' + res.status);
            const html = await res.text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const nextEps = parseEpisodesFromDoc(doc);
            if (!nextEps.length) return null;
            const first = nextEps[0];
            return {
                season: Number(nextSeason.season),
                episode: Number(first.episode),
                id: String(first.id),
                title: first.title || '',
                episodes: nextEps
            };
        }

        async function fetchEpisodeVideoUrl(id) {
            let lastErr = null;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const head = await fetch('/ajax/video', {
                        method: 'HEAD',
                        credentials: 'same-origin',
                        cache: 'no-store',
                        headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
                    });
                    const dateHdr = head.headers.get('date');
                    const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
                    const clientTime = makeSignedClientTime(isFinite(parsed) ? parsed : Date.now());
                    const res = await fetch(`/ajax/video/${encodeURIComponent(id)}?client_time=${encodeURIComponent(clientTime)}`, {
                        credentials: 'same-origin',
                        cache: 'no-store',
                        headers: {
                            'X-Requested-With': 'XMLHttpRequest',
                            'Accept': 'application/json, text/javascript, */*; q=0.01'
                        }
                    });
                    if (!res.ok) throw new Error('video HTTP ' + res.status);
                    const data = await res.json();
                    const url = data && data.url ? String(data.url) : '';
                    if (!url || !looksLikeVideoUrl(url)) throw new Error('bad video url');
                    return url;
                } catch (e) {
                    lastErr = e;
                    await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                }
            }
            throw lastErr || new Error('video fetch failed');
        }

        function persistPlayerEpisode(url, series) {
            try {
                const payload = JSON.stringify({
                    url: url,
                    pageUrl: (series && series.baseUrl) || location.href,
                    ts: Date.now(),
                    urls: [url],
                    series: series || null
                });
                if (typeof GM.setValue === 'function') {
                    try { const pr = GM.setValue(STORE_CURRENT, payload); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                    try { const pr = GM.setValue(STORE_LAST, url); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
                }
            } catch (e) {}
        }

        let switchingEpisode = false;
        async function goToNextEpisode() {
            if (switchingEpisode || !seriesInfo) return;
            switchingEpisode = true;
            try {
                const next = await resolveNextEpisode();
                if (!next) {
                    showPlayerPopup('Больше серий нет');
                    return;
                }
                const nextUrl = await fetchEpisodeVideoUrl(next.id);
                seriesInfo = Object.assign({}, seriesInfo, {
                    season: next.season,
                    episode: next.episode,
                    episodeId: next.id,
                    episodeTitle: next.title || '',
                    episodes: next.episodes || seriesInfo.episodes
                });
                candidateList = [nextUrl];
                failedSrcs.clear();
                loadNewSource(nextUrl, { autoplay: true });
                updateNextButton();
                persistPlayerEpisode(nextUrl, seriesInfo);
            } catch (e) {
                showPlayerPopup('Не удалось переключить серию');
            } finally {
                switchingEpisode = false;
            }
        }

        if (nextBtn) nextBtn.onclick = () => { goToNextEpisode(); };
        updateNextButton();

        v.addEventListener('ended', () => {
            p.innerText = 'PLAY';
            if (seriesInfo) goToNextEpisode();
        });

        // --- Актуальные ссылки/токены в открытой вкладке плеера без переоткрытия ---
        function applyLiveValue(raw) {
            if (!raw) return;
            const p = parseStoredPayload(raw);
            if (!p) return;
            if (minTs && (!p.ts || p.ts < minTs)) return;
            if (p.series) {
                seriesInfo = p.series;
                updateNextButton();
            }
            if (!p.url) return;
            if (!looksLikeVideoUrl(p.url)) return;
            if (p.urls.length) {
                candidateList = p.urls.filter(u => looksLikeVideoUrl(u));
                if (candidateList.indexOf(p.url) === -1) candidateList.unshift(p.url);
            }
            if (p.url !== currentSrc) loadNewSource(p.url);
        }

        try {
            if (typeof GM_addValueChangeListener === 'function') {
                GM_addValueChangeListener(STORE_CURRENT, (name, oldValue, newValue, remote) => {
                    if (!remote) return;
                    applyLiveValue(newValue);
                });
            }
        } catch (e) {}

        // Резервное отслеживание (если слушатель недоступен)
        let lastPolled = rawCurrent || '';
        setInterval(async () => {
            try {
                const raw = await GM.getValue(STORE_CURRENT, '');
                if (raw && raw !== lastPolled) {
                    lastPolled = raw;
                    applyLiveValue(raw);
                }
            } catch (e) {}
        }, 1500);

        v.src = videoSrc;
        zoomLayer.appendChild(v);

        initAutoHideUI();
    }

    function installParserHooks() {
        // Сетевые запросы страницы: ссылка может мелькнуть в fetch/XHR и не остаться в DOM
        try {
            const origFetch = window.fetch;
            if (typeof origFetch === 'function') {
                window.fetch = function (input, init) {
                    try {
                        const u = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                        if (u) noteNetworkUrl(u);
                    } catch (e) {}
                    return origFetch.apply(this, arguments);
                };
            }
        } catch (e) {}
        try {
            const origOpen = XMLHttpRequest.prototype.open;
            XMLHttpRequest.prototype.open = function (method, url) {
                try { noteNetworkUrl(String(url)); } catch (e) {}
                return origOpen.apply(this, arguments);
            };
        } catch (e) {}
        try {
            if (typeof PerformanceObserver === 'function') {
                const po = new PerformanceObserver(list => {
                    try {
                        list.getEntries().forEach(en => {
                            if (en && en.name && looksLikeVideoUrl(en.name)) noteNetworkUrl(en.name);
                        });
                    } catch (e) {}
                });
                po.observe({ type: 'resource', buffered: true });
            }
        } catch (e) {}

        // SPA-переходы по каталогу/фильмам
        try {
            ['pushState', 'replaceState'].forEach(fn => {
                const orig = history[fn];
                if (typeof orig !== 'function') return;
                history[fn] = function () {
                    const res = orig.apply(this, arguments);
                    try { banner(); schedulePublish(30); } catch (e) {}
                    return res;
                };
            });
        } catch (e) {}
        window.addEventListener('popstate', () => { banner(); schedulePublish(30); });
        window.addEventListener('hashchange', () => { banner(); schedulePublish(30); });

        // Видео: ловим смену src/появление плеера сразу, не дожидаясь опроса
        ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'durationchange', 'emptied'].forEach(ev => {
            document.addEventListener(ev, e => {
                if (e.target && e.target.tagName === 'VIDEO') schedulePublish(20);
            }, true);
        });
        document.addEventListener('DOMContentLoaded', () => { banner(); schedulePublish(20); }, true);
        window.addEventListener('load', () => schedulePublish(20), true);
        try {
            const mo = new MutationObserver(muts => {
                let hit = false;
                for (const m of muts) {
                    if (m.type === 'attributes') {
                        const t = m.target;
                        if (t && /^(VIDEO|SOURCE)$/.test(t.tagName)) { hit = true; break; }
                    } else {
                        for (const n of m.addedNodes) {
                            if (n.nodeType === 1 && (/^(VIDEO|SOURCE)$/.test(n.tagName) || (n.querySelector && n.querySelector('video, source')))) { hit = true; break; }
                        }
                    }
                    if (hit) break;
                }
                if (hit) schedulePublish(20);
            });
            const root = document.documentElement || document;
            mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-src', 'data-video', 'data-video-src'] });
        } catch (e) {}
    }

    if (!window.location.href.includes('/player')) {
        installParserHooks();
        banner();
        publishBest(false);
        let pollDelay = 400;
        const poll = () => {
            const url = publishBest(false);
            pollDelay = url ? 1200 : 400;
            setTimeout(poll, pollDelay);
        };
        setTimeout(poll, pollDelay);
        setInterval(banner, 1500);
    } else {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
        else render();
    }
})();
