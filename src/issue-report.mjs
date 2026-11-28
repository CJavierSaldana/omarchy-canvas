const newIssue = 'https://github.com/CJavierSaldana/omarchy-canvas/issues/new';
const urlLimit = 3500;

function clean(value) {
  return String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\b(?:https?|file|blob):\/\/[^\s<>"`]+/gi, '[URL]')
    .trim();
}

// GitHub receives the title and body in the URL. Measure the encoded text so
// that Unicode diagnostics also fit when GitHub redirects through sign-in.
function encodedLength(text) {
  return new URLSearchParams({ v: text }).toString().length - 2;
}
function fit(text, budget) {
  if (encodedLength(text) <= budget) return text;
  let prefix = '', used = 3;
  for (const character of text) {
    used += encodedLength(character);
    if (used > budget) break;
    prefix += character;
  }
  return prefix + '...';
}
function oneLine(value, budget) {
  return fit(clean(value).replace(/\s+/g, ' '), budget);
}

function crashExcerpt(details, message) {
  // A crash report can contain thousands of graphics extensions. Give the
  // underlying exception priority over stack frames and routine startup logs.
  const lines = [...new Set(clean(details).split('\n').map(line => line.trim()).filter(line => line && line !== message))];
  const causes = lines.filter(line => /what\(\)|assertion|uncaught|out of memory|CBackend::create\(\) failed|EGL_NOT_INITIALIZED/i.test(line));
  const errors = lines.filter(line => /exception|critical|fatal|failed to|could not|SIGABRT|aborted|signal [0-9]+/i.test(line));
  const frames = lines.filter(line => /^(#\d+|Backtrace)|exited with status|CBackend::|EGL_|std::/i.test(line));
  return [...new Set([...causes, ...errors, ...frames, ...lines.slice(-5)])]
    .slice(0, 12).map(line => '    ' + fit(line, 400)).join('\n');
}

export function buildIssueURL({
  message, stage, elapsed, userAgent, modes = [], build, cpus, memoryMiB, graphics, details,
} = {}) {
  const url = new URL(newIssue);
  const summary = oneLine(message, 580) || 'Omarchy Canvas could not start.';
  url.searchParams.set('title', 'Omarchy Canvas failure: ' + fit(summary, 120));
  const fields = [
    ['Stage', oneLine(stage, 230)], ['Elapsed time', oneLine(elapsed, 70)],
    ['Browser', oneLine(userAgent, 420)], ['Mode', oneLine(modes.join(', '), 140)],
    ['Launcher build', oneLine(build, 64)],
  ];
  if (Number.isInteger(cpus)) fields.push(['Guest CPUs', String(cpus)]);
  if (Number.isInteger(memoryMiB)) fields.push(['Guest RAM', memoryMiB + ' MiB']);
  if (graphics === '+virgl' || graphics === '-virgl') fields.push(['Guest graphics', graphics]);
  const session = fields.filter(([, value]) => value).map(([label, value]) => '- ' + label + ' — ' + value);
  const body = ['## Failure', '    ' + summary];
  if (session.length) body.push('## Session', session.join('\n'));
  body.push('## Steps to reproduce', 'What were you doing when the error appeared?');
  const excerpt = crashExcerpt(details, clean(message));
  if (excerpt) body.push('## Diagnostic excerpt');
  url.searchParams.set('body', body.join('\n\n') + (excerpt ? '\n\n' : ''));
  if (excerpt) {
    const budget = urlLimit - url.href.length;
    url.searchParams.set('body', url.searchParams.get('body') + fit(excerpt, budget));
  }
  return url;
}
