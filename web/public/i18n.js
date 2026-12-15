'use strict';

const I18n = (() => {
    const RTL_CODES = new Set(['ar', 'fa', 'he', 'ur']);
    let _strings = {};
    let _lang = 'en';
    let _dir = 'ltr';
    let _manifest = [];

    function _dirFor(code) {
        const entry = _manifest.find(m => m.code === code);
        if (entry && entry.dir) return entry.dir === 'rtl' ? 'rtl' : 'ltr';
        return RTL_CODES.has(String(code).split('-')[0]) ? 'rtl' : 'ltr';
    }

    function t(key, ...args) {
        let s = _strings[key];
        if (s === undefined) return key;
        args.forEach((v, i) => {
            s = s.replaceAll(`{${i}}`, v);
        });
        return s;
    }

    async function _fetchManifest() {
        try {
            const r = await fetch('/locales/manifest.json');
            const d = await r.json();
            _manifest = d.languages || [];
        } catch {
            _manifest = [{code: 'en', name: 'English'}];
        }
    }

    async function load(code) {
        try {
            const r = await fetch(`/locales/${code}.xml`);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const raw = await r.text();
            const doc = new DOMParser().parseFromString(raw, 'application/xml');
            const err = doc.querySelector('parsererror');
            if (err) throw new Error('XML parse error');
            _strings = {};
            doc.querySelectorAll('t[id]').forEach(node => {
                _strings[node.getAttribute('id')] = node.textContent;
            });
            _lang = code;
            _dir = _dirFor(code);
            localStorage.setItem('mhdlang', code);
            const root = document.documentElement;
            root.setAttribute('lang', code);
            root.setAttribute('dir', _dir);
            _applyDOM();
            document.dispatchEvent(new CustomEvent('langchange', {detail: {lang: code, dir: _dir}}));
        } catch (e) {
            if (code !== 'en') {
                console.warn(`[i18n] Failed to load "${code}", falling back to English.`, e);
                await load('en');
            }
        }
    }

    function _applyDOM() {
        document.querySelectorAll('[data-i18n]').forEach(el => {
            el.textContent = t(el.getAttribute('data-i18n'));
        });
        document.querySelectorAll('[data-i18n-ph]').forEach(el => {
            el.placeholder = t(el.getAttribute('data-i18n-ph'));
        });
        document.querySelectorAll('[data-i18n-title]').forEach(el => {
            el.title = t(el.getAttribute('data-i18n-title'));
        });
        document.querySelectorAll('[data-i18n-aria]').forEach(el => {
            el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
        });
        document.querySelectorAll('[data-i18n-opt]').forEach(el => {
            el.textContent = t(el.getAttribute('data-i18n-opt'));
        });
        _buildLangSelect();
    }

    function _buildLangSelect() {
        const sel = document.getElementById('langSel');
        if (!sel) return;
        sel.innerHTML = '';
        _manifest.forEach(m => {
            const o = document.createElement('option');
            o.value = m.code;
            o.textContent = m.name;
            o.selected = m.code === _lang;
            sel.appendChild(o);
        });
    }

    async function init() {
        await _fetchManifest();
        const saved = localStorage.getItem('mhdlang') || 'en';
        await load(saved);
    }

    function getLang() {
        return _lang;
    }

    function getManifest() {
        return _manifest;
    }

    function getDir() {
        return _dir;
    }

    return {t, load, init, getLang, getDir, getManifest};
})();
