import { agentTabs, sameAgentTab } from '../lib/bsk-tabs.mjs';

export const stopInspection = message => Object.assign(new Error(message), { stopBatch: true });
const ambiguous = () => stopInspection('无法确认原作品管理页和本次预览标签的归属，已停止本轮回采。');

function pageAt(value, hosts, path) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    hosts.includes(url.hostname) && path.test(url.pathname);
}
export const managePageURL = value => pageAt(value, ['creator.douyin.com'], /^\/creator-micro\/content\/manage\/?$/);
export const selfProfileURL = value => pageAt(value, ['www.douyin.com', 'douyin.com'], /^\/user\/self\/?$/);

const hasTab = (tabs, tab) => tabs.some(current => sameAgentTab(tab, current));
const active = tabs => tabs.find(tab => tab.active);

// A session can contain tabs unrelated to this click. Only claim a single
// observed self-profile tab, with the original management tab still present.
export class InspectionTabs {
  constructor(publisher, session) {
    this.publisher = publisher;
    this.session = session;
  }
  async list() {
    return agentTabs(await this.publisher.command(['tab', 'list', '--session', this.session, '--scope', 'agent']), this.session);
  }
  async start(previous) {
    const tabs = await this.list();
    this.home = active(tabs);
    if (!this.home || previous && !sameAgentTab(previous, this.home)) throw ambiguous();
    this.others = tabs.filter(tab => tab.tab_id !== this.home.tab_id);
  }
  async beforeClick() {
    const tabs = await this.list(), manage = active(tabs);
    if (!manage || !managePageURL(manage.url)) return false;
    if (this.home && (!sameAgentTab({ ...this.home, url: manage.url }, manage) ||
        tabs.length !== this.others.length + 1 || !this.others.every(tab => hasTab(tabs, tab)))) throw ambiguous();
    this.manage = manage;
    this.original = tabs;
    return true;
  }
  async previewAfterClick() {
    const tabs = await this.list();
    // Once a page disappears, never attribute a later tab to the old click.
    // Even a valid profile URL could belong to a different action.
    if (!this.original.every(tab => hasTab(tabs, tab))) return false;
    const additions = tabs.filter(tab => !this.original.some(before => before.tab_id === tab.tab_id));
    if (additions.length > 1) return false;
    if (additions.length === 0) return this.pending ? false : null;
    const [tab] = additions;
    if (tab.opener_tab_id !== undefined && tab.opener_tab_id !== this.manage.tab_id ||
        this.manage.window_id !== undefined && tab.window_id !== this.manage.window_id ||
        this.pending && !sameAgentTab({ ...this.pending, url: tab.url }, tab)) return false;
    if (!selfProfileURL(tab.url)) {
      // Keep the observed identity across a blank page or first-party redirect.
      if (tab.url !== 'about:blank' && !pageAt(tab.url, ['www.douyin.com', 'douyin.com', 'creator.douyin.com'], /^\//)) return false;
      this.pending = tab;
      return null;
    }
    this.preview = tab;
    return tab;
  }
  async clearPreview() {
    const current = await this.list();
    const home = current.find(tab => tab.tab_id === this.home.tab_id);
    if (!home || !sameAgentTab({ ...this.home, url: home.url }, home) || !managePageURL(home.url) ||
        this.manage && !sameAgentTab(this.manage, home) || !this.others.every(tab => hasTab(current, tab))) throw ambiguous();
    const additions = current.filter(tab => tab.tab_id !== home.tab_id && !hasTab(this.others, tab));
    const focused = active(current);
    if (!additions.length && sameAgentTab(home, focused)) return home;
    if (additions.length !== 1 || !sameAgentTab(this.preview, additions[0]) ||
        !sameAgentTab(home, focused) && !sameAgentTab(this.preview, focused)) throw ambiguous();
    if (!sameAgentTab(home, focused))
      await this.publisher.command(['tab', 'select', String(home.tab_id), '--session', this.session]);
    await this.publisher.command(['tab', 'close', String(this.preview.tab_id), '--session', this.session]);
    const after = await this.list();
    if (after.length !== this.others.length + 1 || !sameAgentTab(home, active(after)) ||
        !this.others.every(tab => hasTab(after, tab))) throw ambiguous();
    return home;
  }
}
