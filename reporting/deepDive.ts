/**
 * Deep-dive additions to the Custom Metrics category, made after Lighthouse has audited the flow: per-step
 * `web-vitals-overview` and `frontend-issues` audits, and HTML report enhancements.
 */
import type * as LH from 'lighthouse/types/lh.js';
import { svgToDataUri } from './charts/svg.js';
import { STATUS_TEXT, buildVitalsChart, formatVitalLimit, vitalValueText, type MissingVital, type VitalRow } from './charts/vitalsChart.js';
import { METRIC_RULES, metricScoring, scoreStatus, type FrontendIssue, type IssuePriority } from './frontendIssues.js';

import { CUSTOM_CATEGORY_ID } from '../settings/configLoader.js';

/** Category that receives the deep-dive audits. */
export const DEEP_DIVE_CATEGORY = CUSTOM_CATEGORY_ID;
/** Audits whose SVG chart thumbnails are shown full width and open in a new tab when clicked. */
export const CHART_AUDITS = ['network-waterfall', 'web-vitals-overview', 'tbt-breakdown', 'main-thread-timeline', 'js-hotspots'];

type AuditResult = LH.Result['audits'][string];

type VitalStep = 'navigation' | 'timespan';

interface VitalInfo {
    meaning: string;
    steps: VitalStep[];
    /** Google's limits for real visits (https://web.dev/articles/vitals), where there are any. */
    official?: { good: number; poor: number };
    core?: boolean;
}

const VITAL_INFO: Record<string, VitalInfo> = {
    'largest-contentful-paint': { meaning: 'Time until the main content is visible', steps: ['navigation'], official: { good: 2500, poor: 4000 }, core: true },
    'total-blocking-time': { meaning: 'Time in which the page couldn\'t react to input', steps: ['navigation', 'timespan'] },
    'cumulative-layout-shift': { meaning: 'How much visible content jumps around', steps: ['navigation', 'timespan'], official: { good: 0.1, poor: 0.25 }, core: true },
    'first-contentful-paint': { meaning: 'Time until the first text or image is visible', steps: ['navigation'], official: { good: 1800, poor: 3000 } },
    'speed-index': { meaning: 'How fast the visible part of the page fills up', steps: ['navigation'] },
    'interaction-to-next-paint': { meaning: 'Time from a click or key press to its effect', steps: ['timespan'], official: { good: 200, poor: 500 }, core: true },
};

/** Why a metric that belongs to this kind of step has no value. */
function missingReason(lhr: LH.Result, audit: AuditResult): string {
    if (audit.errorMessage) return audit.errorMessage;
    if (audit.id !== 'interaction-to-next-paint') return 'Lighthouse reported no value.';
    return lhr.configSettings.throttlingMethod === 'simulate'
        ? 'Lighthouse can\'t measure INP with simulated throttling.'
        : 'Chrome recorded no click, tap or key press in this step. Scrolling and clicks made by JavaScript (element.click()) don\'t count.';
}

/** Lighthouse's metrics of a step against their limits, as a chart and a table with what the chart doesn't say. */
export function buildWebVitalsAudit(lhr: LH.Result): AuditResult | undefined {
    const step = lhr.gatherMode as VitalStep;
    const rows: Array<VitalRow & { id: string }> = [];
    const missing: Array<MissingVital & { id: string }> = [];
    const otherStep: string[] = [];
    const notInRun: string[] = [];
    for (const rule of METRIC_RULES) {
        const info = VITAL_INFO[rule.id];
        const audit = lhr.audits[rule.id];
        const base = { id: rule.id, label: `${rule.name} (${rule.short})`, meaning: info?.meaning, core: info?.core };
        const scoring = audit && metricScoring(audit, rule);
        if (audit && scoring && audit.numericValue !== undefined && audit.score !== null) {
            rows.push({ ...base, value: audit.numericValue, good: scoring.p10, poor: scoring.median, unit: rule.unit, status: scoreStatus(audit.score) });
        } else if (info && !info.steps.includes(step)) {
            otherStep.push(rule.short);
        } else if (audit) {
            missing.push({ ...base, reason: missingReason(lhr, audit) });
        } else {
            notInRun.push(rule.short);
        }
    }
    if (!rows.length && !missing.length) return undefined;

    const short = (id: string) => METRIC_RULES.find(r => r.id === id)!.short;
    const names = (list: Array<{ id: string }>) => list.map(r => short(r.id)).join(', ');
    const [poor, average, good] = (['poor', 'average', 'good'] as const).map(status => rows.filter(r => r.status === status));
    const displayValue = [
        poor.length ? `Poor: ${names(poor)}` : '',
        average.length ? `Needs improvement: ${names(average)}` : '',
        good.length ? (good.length > 1 && good.length === rows.length && !missing.length ? `All ${good.length} good` : `${good.length} good`) : '',
        missing.length ? `Not measured: ${names(missing)}` : '',
    ].filter(Boolean).join(' · ');

    const device = lhr.configSettings.formFactor;
    const official = (r: VitalRow & { id: string }) => VITAL_INFO[r.id]?.official;
    const stricter = rows.some(r => r.good < (official(r)?.good ?? 0));
    const audit = {
        id: 'web-vitals-overview',
        title: 'Web Vitals at a glance',
        description: `Which of Lighthouse's metrics are good in this step and which need work: start with the poor ones. The limits are those of Lighthouse for ${device} tests` +
            `${stricter ? ', which are stricter than Google\'s limits for real visits' : ''}. ` +
            'LCP, CLS and INP are the [Core Web Vitals](https://web.dev/articles/vitals), the metrics Google uses to judge real visits.',
        score: null,
        scoreDisplayMode: 'informative',
        displayValue,
    };
    // A page that failed to load: one reason for all metrics instead of a chart without values.
    if (!rows.length && new Set(missing.map(m => m.reason)).size === 1) {
        return { ...audit, explanation: missing[0].reason } as unknown as AuditResult;
    }

    const chart = buildVitalsChart(
        'Web Vitals at a glance',
        `${step === 'navigation' ? 'Page load' : 'User interaction'} · Lighthouse's limits for ${device}`,
        rows,
        {
            missing,
            notes: [
                rows.length ? 'The dark mark shows where the value lies. Every zone has a scale of its own, from one limit to the next.' : '',
                otherStep.length ? `Only measured in ${step === 'navigation' ? 'interaction steps' : 'page loads'}: ${otherStep.join(', ')}.` : '',
                notInRun.length ? `Left out by the configuration of this run: ${notInRun.join(', ')}.` : '',
            ].filter(Boolean),
        },
    );

    const refs = lhr.categories.performance?.auditRefs ?? [];
    const totalWeight = refs.reduce((sum, ref) => sum + ref.weight, 0);
    // Lighthouse gives a performance score to page loads only.
    const weights = step === 'navigation' && totalWeight > 0;
    const googleLimits = (r: VitalRow & { id: string }) => {
        const limits = official(r);
        if (!limits) return 'None, a lab metric';
        if (limits.good === r.good && limits.poor === r.poor) return 'Same as here';
        return `Good up to ${formatVitalLimit(limits.good, r.unit)}, poor above ${formatVitalLimit(limits.poor, r.unit)}`;
    };
    return {
        ...audit,
        details: {
            type: 'list',
            items: [
                { type: 'list-section', value: { type: 'table', headings: [{ key: 'chart', valueType: 'thumbnail', label: '' }], items: [{ chart: svgToDataUri(chart) }] } },
                ...(rows.length ? [{
                    type: 'list-section',
                    value: {
                        type: 'table',
                        headings: [
                            { key: 'metric', valueType: 'link', label: 'Metric (with guide)' },
                            { key: 'value', valueType: 'text', label: 'Value' },
                            { key: 'status', valueType: 'text', label: 'Status' },
                            { key: 'score', valueType: 'text', label: 'Score (0-100)' },
                            ...(weights ? [{ key: 'weight', valueType: 'text', label: 'Share of the performance score' }] : []),
                            { key: 'official', valueType: 'text', label: 'Google\'s limits for real visits' },
                        ],
                        // In the order of the chart.
                        items: [...rows.filter(r => r.core), ...rows.filter(r => !r.core)].map(r => ({
                            metric: { type: 'link', text: r.label, url: METRIC_RULES.find(rule => rule.id === r.id)!.reference },
                            value: vitalValueText(r),
                            status: STATUS_TEXT[r.status],
                            score: String(Math.round(lhr.audits[r.id].score! * 100)),
                            ...(weights ? { weight: `${Math.round((refs.find(ref => ref.id === r.id)?.weight ?? 0) / totalWeight * 100)}%` } : {}),
                            official: googleLimits(r),
                        })),
                    },
                }] : []),
            ],
        },
    } as unknown as AuditResult;
}

/** The issues that occur in one step, as a report audit. */
export function buildIssuesAudit(stepIndex: number, issues: FrontendIssue[], files?: IssueFiles): AuditResult {
    const inStep = issues.filter(i => i.occurrences.some(o => o.stepIndex === stepIndex));
    const count = (p: IssuePriority) => inStep.filter(i => i.priority === p).length;
    const exported = files ? ` The issues of all steps, with stable ids, are exported to ${files.markdown}, ${files.json} and ${files.jiraCsv} (Jira CSV import).` : '';
    return {
        id: 'frontend-issues',
        title: 'Issues for frontend developers',
        description: 'Prioritized findings from this step, built from Lighthouse\'s failing insights and diagnostics, the metrics and the ' +
            `Total Blocking Time breakdown (P1 first; expand a row for the evidence).${exported}`,
        score: null,
        scoreDisplayMode: 'informative',
        displayValue: inStep.length ? `${inStep.length} issues: ${count('P1')} P1 · ${count('P2')} P2 · ${count('P3')} P3` : 'No issues found',
        details: inStep.length ? {
            type: 'table',
            headings: [
                { key: 'priority', valueType: 'text', label: 'Priority' },
                { key: 'title', valueType: 'text', label: 'Issue', subItemsHeading: { key: 'evidence', valueType: 'text' } },
                { key: 'metrics', valueType: 'text', label: 'Metrics' },
                { key: 'impact', valueType: 'text', label: 'Impact in this step' },
                { key: 'owner', valueType: 'text', label: 'Owner' },
                { key: 'id', valueType: 'text', label: 'ID' },
            ],
            items: inStep.map(issue => {
                const occurrence = issue.occurrences.find(o => o.stepIndex === stepIndex)!;
                return {
                    priority: issue.priority,
                    title: issue.title,
                    metrics: issue.metrics.join(', ') || '-',
                    impact: occurrence.impact,
                    owner: issue.owner,
                    id: issue.id,
                    subItems: { type: 'subitems', items: occurrence.evidence.slice(0, 8).map(evidence => ({ evidence })) },
                };
            }),
        } : undefined,
    } as unknown as AuditResult;
}

export interface IssueFiles {
    markdown: string;
    json: string;
    jiraCsv: string;
}

/**
 * Adds the `web-vitals-overview` and `frontend-issues` audits to the top of the Custom Metrics category
 * of every step that has it (navigation and timespan steps).
 */
export function enrichFlowResult(flowResult: LH.FlowResult, issues: FrontendIssue[], files?: IssueFiles): void {
    flowResult.steps.forEach((step, stepIndex) => {
        const category = step.lhr.categories[DEEP_DIVE_CATEGORY];
        if (!category) return;
        const added: string[] = [];
        step.lhr.audits['frontend-issues'] = buildIssuesAudit(stepIndex, issues, files);
        added.push('frontend-issues');
        const vitals = buildWebVitalsAudit(step.lhr);
        if (vitals) {
            step.lhr.audits['web-vitals-overview'] = vitals;
            added.push('web-vitals-overview');
        }
        category.auditRefs = [...added.map(id => ({ id, weight: 0 })), ...category.auditRefs.filter(ref => !added.includes(ref.id))];
    });
}

// ── HTML report enhancements ───────────────────────────────────────────

const sel = (suffix: string) => CHART_AUDITS.map(id => `[id="${id}"] ${suffix}`).join(',\n  ');

const DEEP_DIVE_CSS = `
<style>
  /* Use the window's width: the default 840 px column shrank the charts to about half their size. */
  .lh-vars { --report-content-max-width: 1440px !important; }
  /* ── Custom Metrics charts (incl. the network waterfall): full width, inlined by the script below ── */
  ${sel('.lh-table-column--thumbnail')} { width: 100%; }
  ${sel('.lh-thumbnail')} { width: 100%; height: auto; max-width: 100%; object-fit: contain; cursor: pointer; }
  ${sel('table:has(.lh-thumbnail) thead')} { display: none; }
  ${sel('.lh-details')} { overflow-x: auto; }
  ${sel('table:has(.lh-thumbnail)')} { table-layout: fixed; width: 100%; }
  .lh-fw-chart__bar { display: flex; justify-content: flex-end; margin-bottom: 6px; }
  .lh-fw-chart__open { font: 12px system-ui, 'Segoe UI', Roboto, sans-serif; color: #1967d2; background: #fff;
    border: 1px solid #dadce0; border-radius: 4px; padding: 3px 8px; cursor: pointer; }
  /* A narrow window scrolls the chart instead of shrinking its text further. The script sets --chart-width. */
  .lh-fw-chart__scroll { overflow-x: auto; }
  .lh-fw-chart__scroll > svg { display: block; width: 100%; height: auto; margin: 0 auto;
    min-width: min(760px, var(--chart-width)); max-width: max(1100px, var(--chart-width)); }
  @media print {
    .lh-fw-chart__bar { display: none; }
    .lh-fw-chart__scroll { overflow: visible; }
    .lh-fw-chart__scroll > svg { min-width: 0; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  }
  .lh-list-section__title { font-weight: 600; }
  #lh-fw-panel { position: fixed; right: 16px; bottom: 16px; z-index: 10000; max-width: 360px; padding: 10px 14px;
    background: #fff; color: #202124; border: 1px solid #dadce0; border-radius: 8px; box-shadow: 0 2px 12px rgba(0,0,0,.18);
    font: 13px/1.45 system-ui, 'Segoe UI', Roboto, sans-serif; }
  #lh-fw-panel a { color: #1a73e8; }
  #lh-fw-panel button { float: right; border: 0; background: none; font-size: 16px; line-height: 1; cursor: pointer; color: #5f6368; }
  #lh-fw-panel .p1 { color: #c5221f; font-weight: 600; }
</style>`;

const DEEP_DIVE_SCRIPT = `
<script>
  (function() {
    var CHARTS = ${JSON.stringify(CHART_AUDITS.map(id => `[id="${id}"] .lh-thumbnail`).join(', '))};
    var PREFIX = 'data:image/svg+xml;base64,';
    function decode(src) {
      var bytes = atob(src.slice(PREFIX.length));
      return decodeURIComponent(bytes.split('').map(function(c) {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
      }).join(''));
    }
    function auditTitle(el) {
      var audit = el.closest('.lh-audit');
      var t = audit && audit.querySelector('.lh-audit__title');
      return t ? t.textContent : 'Chart';
    }
    /* Charts contain names, titles and URLs of the tested page. The builders escape them. Should one forget to, only drawing
       elements get out of this parser, whose document never runs scripts or loads anything. */
    var ALLOWED = /^(svg|g|defs|style|title|desc|text|tspan|rect|line|path|circle|ellipse|polygon|polyline|pattern|clipPath|mask|marker|linearGradient|radialGradient|stop|use)$/;
    var EXTERNAL = /url\\((?!\\s*["']?#)|@import|image-set|\\\\/i;
    function parseChart(svgText) {
      var svg = new DOMParser().parseFromString(svgText, 'text/html').querySelector('svg');
      if (!svg) return null;
      [svg].concat(Array.from(svg.querySelectorAll('*'))).forEach(function(el) {
        if (el.namespaceURI !== 'http://www.w3.org/2000/svg' || !ALLOWED.test(el.localName) ||
            (el.localName === 'style' && EXTERNAL.test(el.textContent))) { el.remove(); return; }
        Array.from(el.attributes).forEach(function(attr) {
          if (/^on/i.test(attr.name) || attr.localName === 'style' || EXTERNAL.test(attr.value) ||
              (attr.localName === 'href' && attr.value.charAt(0) !== '#')) el.removeAttribute(attr.name);
        });
      });
      var w = parseFloat(svg.getAttribute('width')), h = parseFloat(svg.getAttribute('height'));
      if (w && h && !svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      svg.removeAttribute('width');
      svg.removeAttribute('height');
      svg.style.setProperty('--chart-width', (w || 900) + 'px');
      return svg;
    }
    /* Built from nodes, never from markup: the new tab has the same rights as the report. */
    function openFull(content, title) {
      var w = window.open('', '_blank');
      if (!w) return;
      var doc = w.document;
      doc.title = title;
      var style = doc.createElement('style');
      style.textContent = 'body{margin:0;background:#fff}svg,img{display:block;margin:0 auto;width:100%;height:auto;' +
        'min-width:var(--chart-width);max-width:calc(1.6*var(--chart-width))}';
      doc.head.appendChild(style);
      doc.body.appendChild(doc.importNode(content, true));
    }
    /* The chart's own CSS would apply to the whole report once inlined: scope it to the chart. */
    function scopeStyles(svg, scope) {
      svg.querySelectorAll('style').forEach(function(style) {
        style.textContent = style.textContent.replace(/(^|\\})([^{}]+)\\{/g, function(m, close, selectors) {
          return close + selectors.split(',').map(function(s) { return scope + ' ' + s.trim(); }).join(',') + '{';
        });
      });
    }
    var counter = 0;
    /* Charts are inlined as SVG: crisp at any size, and hovering a bar / row shows its details in place. */
    function inline(img) {
      if (img.dataset.chartReady) return;
      img.dataset.chartReady = '1';
      var src = img.getAttribute('src') || '';
      if (src.indexOf(PREFIX) !== 0) return;
      var chart;
      try { chart = parseChart(decode(src)); } catch (e) { return; }
      if (!chart) return;
      var svg = document.importNode(chart, true);
      var holder = document.createElement('div');
      holder.className = 'lh-fw-chart';
      holder.id = 'lh-fw-chart-' + (++counter);
      var bar = document.createElement('div');
      bar.className = 'lh-fw-chart__bar';
      var scroll = document.createElement('div');
      scroll.className = 'lh-fw-chart__scroll';
      scroll.appendChild(svg);
      holder.appendChild(bar);
      holder.appendChild(scroll);
      scopeStyles(svg, '#' + holder.id);
      /* Unique ids: every chart defines the same patterns, and a reference to one inside a collapsed audit doesn't paint. */
      svg.querySelectorAll('[id]').forEach(function(el) {
        var oldId = el.id;
        el.id = oldId + '-' + counter;
        svg.querySelectorAll('*').forEach(function(n) {
          Array.from(n.attributes).forEach(function(attr) {
            if (attr.value === 'url(#' + oldId + ')') attr.value = 'url(#' + el.id + ')';
            else if (attr.localName === 'href' && attr.value === '#' + oldId) attr.value = '#' + el.id;
          });
        });
      });
      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'lh-fw-chart__open';
      open.textContent = 'Open full size ↗';
      open.title = 'Open the chart in a new tab';
      open.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        openFull(chart, auditTitle(img));
      });
      bar.appendChild(open);
      img.style.display = 'none';
      img.insertAdjacentElement('afterend', holder);
    }
    /* Fallback when an image could not be inlined: click opens it full size. */
    document.addEventListener('click', function(e) {
      var img = e.target.closest ? e.target.closest(CHARTS) : null;
      if (!img || img.style.display === 'none') return;
      e.preventDefault();
      e.stopPropagation();
      var src = img.src || '';
      if (src.indexOf(PREFIX) !== 0) { window.open(src, '_blank'); return; }
      var copy = document.createElement('img');
      copy.src = src;
      copy.style.setProperty('--chart-width', (img.naturalWidth || 900) + 'px');
      openFull(copy, auditTitle(img));
    }, true);
    function scan() { document.querySelectorAll(CHARTS).forEach(inline); }
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
    scan();
  })();
</script>`;

export interface ReportPanel {
    issueCounts: Record<IssuePriority, number>;
    files?: IssueFiles;
    /** Trace files relative to the report, for the DevTools Performance panel. */
    traces: string[];
}

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function panelHtml(panel: ReportPanel): string {
    const total = panel.issueCounts.P1 + panel.issueCounts.P2 + panel.issueCounts.P3;
    const link = (href: string, label: string) => `<a href="${escHtml(href)}" target="_blank">${escHtml(label)}</a>`;
    const traces = panel.traces.length
        ? `<div style="margin-top:6px">DevTools traces (Performance panel → Load profile): ${panel.traces.map((t, i) => link(t, String(i + 1))).join(' · ')}</div>`
        : '';
    return `
<div id="lh-fw-panel" role="complementary" aria-label="Performance deep dive">
  <button type="button" title="Hide" onclick="this.parentNode.remove()">×</button>
  <b>Performance deep dive</b>
  <div>${total} issues for developers: <span class="p1">${panel.issueCounts.P1} P1</span> · ${panel.issueCounts.P2} P2 · ${panel.issueCounts.P3} P3</div>
  ${panel.files ? `<div>${link(panel.files.markdown, 'Markdown')} · ${link(panel.files.json, 'JSON')} · ${link(panel.files.jiraCsv, 'Jira CSV')}</div>` : ''}
  <div style="color:#5f6368">Charts &amp; details: "Custom Metrics" section of each page-load / interaction step.</div>
  ${traces}
</div>`;
}

/**
 * Injects CSS + JS into the Lighthouse HTML report: clickable full-width chart thumbnails
 * (waterfall and deep-dive charts) and, when given, the deep-dive panel with links.
 */
export function injectReportEnhancements(html: string, panel?: ReportPanel): string {
    let out = html.replace('</head>', () => DEEP_DIVE_CSS + DEEP_DIVE_SCRIPT + '\n</head>');
    const bodyEnd = out.lastIndexOf('</body>');
    if (panel && bodyEnd >= 0) out = out.slice(0, bodyEnd) + panelHtml(panel) + '\n' + out.slice(bodyEnd);
    return out;
}
