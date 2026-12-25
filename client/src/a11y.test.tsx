import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { AdminStatusCard } from './components/AdminStatusCard';
import { AskTab } from './components/AskTab';
import { BallFeed } from './components/BallFeed';
import { MatchTabBar } from './components/BottomNav';
import { ChatTab } from './components/ChatTab';
import { ErrorBoundary } from './components/ErrorBoundary';
import { InningsSummaryCard } from './components/InningsSummaryCard';
import { LeaderboardTab } from './components/LeaderboardTab';
import { PredictTab } from './components/PredictTab';
import { SimulatorPanel } from './components/SimulatorPanel';
import { AuthView } from './views/AuthView';
import { MatchListView } from './views/MatchListView';
import type { BallMessage } from './hooks/useMatchSocket';
import type { PublicUser } from './lib/types';

const fanUser: PublicUser = { id: 'u1', email: 'fan@krikbuzz.test', name: 'Asha Fan', role: 'fan' };

const sampleBalls: BallMessage[] = [
  {
    type: 'ball',
    seq: 1,
    matchId: 'demo',
    innings: 1,
    over: 1,
    ball: 1,
    deliveryInOver: 1,
    legal: true,
    runs: 4,
    extras: 0,
    extraType: null,
    wicket: false,
    wicketType: null,
    batter: 'Aarav Rao',
    nonStriker: 'Dev Malhotra',
    bowler: 'Mohit Kapoor',
    commentary: 'FOUR! Aarav Rao hits Mohit Kapoor for 4. 4/0 after 0.1.',
    commentarySource: 'ai',
    score: { runs: 4, wickets: 0, overs: '0.1', legalBalls: 1, runRate: '24.00', innings: 1 },
    ts: new Date().toISOString(),
  },
  {
    type: 'ball',
    seq: 2,
    matchId: 'demo',
    innings: 1,
    over: 1,
    ball: 2,
    deliveryInOver: 2,
    legal: true,
    runs: 0,
    extras: 0,
    extraType: null,
    wicket: true,
    wicketType: 'run-out',
    batter: 'Aarav Rao',
    nonStriker: 'Dev Malhotra',
    bowler: 'Mohit Kapoor',
    commentary: 'WICKET (run-out)! Aarav Rao is run out. 4/1 after 0.2.',
    commentarySource: 'template',
    score: { runs: 4, wickets: 1, overs: '0.2', legalBalls: 2, runRate: '12.00', innings: 1 },
    ts: new Date().toISOString(),
  },
];

async function expectNoSeriousViolations(container: HTMLElement, viewName: string) {
  const results = await axe.run(container, {
    rules: {
      // jsdom does not implement CSS color computation for full contrast checks
      'color-contrast': { enabled: false },
    },
  });
  const bad = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  if (bad.length > 0) {
    console.error(
      `AXE [${viewName}] serious/critical:`,
      bad.map((v) => `${v.id} (${v.impact}): ${v.help} -> ${v.nodes.map((n) => n.html.slice(0, 80)).join(' | ')}`)
    );
  }
  expect(bad, `${viewName} had serious/critical axe violations`).toHaveLength(0);
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (url.includes('/api/matches/demo/predictions/mine')) {
      return jsonRes({ predictions: [] });
    }
    if (url.includes('/api/matches/demo/leaderboard')) {
      return jsonRes({
        leaderboard: [{ rank: 1, userId: 'u1', name: 'Asha Fan', points: 10, predictions: 1 }],
      });
    }
    if (url.includes('/api/matches/demo/chat')) {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { text?: string };
        return jsonRes({
          message: { id: 'c2', user: { id: 'u1', name: 'Asha Fan' }, text: body.text ?? '', ts: new Date().toISOString() },
        });
      }
      return jsonRes({
        messages: [{ id: 'c1', user: { id: 'u2', name: 'Ravi' }, text: 'Great shot!', ts: new Date().toISOString() }],
      });
    }
    if (url.includes('/api/matches/demo/ask')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { question?: string };
      if ((body.question ?? '').toLowerCase().includes('win')) {
        return jsonRes({ answer: "I can't answer that from this match's data.", scope: 'none', ballCount: 0, source: 'refusal' });
      }
      return jsonRes({ answer: '4/1 in 0.2 overs (run rate 12.00).', scope: 'current innings', ballCount: 2, source: 'rules' });
    }
    if (url.includes('/api/admin/status')) {
      return jsonRes({
        uptimeSeconds: 120,
        memory: { heapUsedMB: 20, heapTotalMB: 40, rssMB: 85 },
        wsClients: 5,
        demo: { ballsRetained: 4000, oldestSeq: 500, lastSeq: 4500, chatRows: 25 },
        retention: { ballRetention: 4000, chatRetention: 2000, summaryRetention: 200 },
        ai: { ladder: { commentary: [], planner: [], moderation: [] }, providers: [] },
      });
    }
    if (url.includes('/api/matches')) {
      return jsonRes({
        matches: [
          {
            id: 'demo',
            title: 'Deccan Royals vs Coastal Strikers',
            teamA: 'Deccan Royals',
            teamB: 'Coastal Strikers',
            status: 'live',
            lastSeq: 2,
            score: { runs: 4, wickets: 1, overs: '0.2', legalBalls: 2, runRate: '12.00', innings: 1 },
          },
        ],
      });
    }
    return jsonRes({});
  }) as typeof fetch;
});

describe('Phase 7C automated axe-core accessibility tests', () => {
  it('Match List view has zero serious/critical violations', async () => {
    const { container } = render(
      <main>
        <MatchListView onSelectMatch={() => {}} />
      </main>
    );
    await waitFor(async () => {
      const hits = await screen.findAllByText(/Deccan Royals/i);
      expect(hits.length).toBeGreaterThan(0);
    });
    await expectNoSeriousViolations(container, 'MatchListView');
  });

  it('Sign in and Sign up views have zero serious/critical violations', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <main>
        <AuthView onSuccess={() => {}} onCancel={() => {}} />
      </main>
    );
    await expectNoSeriousViolations(container, 'AuthView:SignIn');

    await user.click(screen.getByRole('tab', { name: /sign up/i }));
    await expectNoSeriousViolations(container, 'AuthView:SignUp');
  });

  it('Live feed with summary card and AI commentary has zero serious/critical violations', async () => {
    const { container } = render(
      <main>
        <InningsSummaryCard
          summary={{
            innings: 1,
            headline: 'Match 1 · Innings 1: 4/1 after 0.2',
            highlights: ['Top scorer: Aarav Rao (4)', 'Best bowler: Mohit Kapoor (0)', 'Boundaries: 1 four'],
            createdAt: new Date().toISOString(),
          }}
        />
        <BallFeed balls={sampleBalls} liveAnnouncement="Wicket! Aarav Rao out." />
      </main>
    );
    await expectNoSeriousViolations(container, 'MatchCentre:Live');
  });

  it('Predict, Board, Chat, and Ask tabs have zero serious/critical violations', async () => {
    const user = userEvent.setup();

    const p = render(
      <main>
        <PredictTab matchId="demo" user={fanUser} nextInnings={1} nextOver={2} refreshSignal={0} onGoAuth={() => {}} />
      </main>
    );
    await waitFor(() => expect(p.container.textContent).toContain('0–5'));
    await expectNoSeriousViolations(p.container, 'PredictTab');
    p.unmount();

    const b = render(
      <main>
        <LeaderboardTab matchId="demo" user={fanUser} liveLeaderboard={null} />
      </main>
    );
    await waitFor(() => expect(b.container.textContent).toContain('Asha Fan'));
    await expectNoSeriousViolations(b.container, 'LeaderboardTab');
    b.unmount();

    const c = render(
      <main>
        <ChatTab matchId="demo" user={fanUser} liveMessages={[]} reconnectSignal={0} onGoAuth={() => {}} />
      </main>
    );
    await waitFor(() => expect(c.container.textContent).toContain('Great shot!'));
    await expectNoSeriousViolations(c.container, 'ChatTab');
    c.unmount();

    const a = render(
      <main>
        <AskTab matchId="demo" user={fanUser} onGoAuth={() => {}} />
      </main>
    );
    const askInput = a.getByRole('textbox');
    await user.type(askInput, 'score?{Enter}');
    await waitFor(() => expect(a.container.textContent).toContain('4/1 in 0.2 overs'));
    await user.type(askInput, 'who will win?{Enter}');
    await waitFor(() => expect(a.container.textContent).toContain("I can't answer that"));
    await expectNoSeriousViolations(a.container, 'AskTab');
    a.unmount();
  });

  it('Admin cards have zero serious/critical violations', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <main>
        <SimulatorPanel matchId="demo" initialRunning={true} />
        <AdminStatusCard />
      </main>
    );
    await user.click(screen.getByRole('button', { name: /system & ai status/i }));
    await waitFor(() => expect(container.textContent).toContain('4000'));
    await expectNoSeriousViolations(container, 'AdminCards');
  });

  it('404 page and ErrorBoundary fallback have zero serious/critical violations', async () => {
    window.history.replaceState(null, '', '/does-not-exist');
    const nf = render(<App />);
    await waitFor(() => expect(nf.container.textContent).toContain('404'));
    await expectNoSeriousViolations(nf.container, 'NotFoundView');
    nf.unmount();

    const Broken = () => {
      throw new Error('boom');
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const eb = render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>
    );
    expect(eb.container.textContent).toContain('Something went wrong');
    await expectNoSeriousViolations(eb.container, 'ErrorBoundary');
    errSpy.mockRestore();
  });
});

describe('Phase 7C keyboard navigation tests', () => {
  it('supports ArrowRight, ArrowLeft, Home, and End on the MatchTabBar tablist', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<MatchTabBar activeTab="live" onChange={onChange} />);

    const desktopList = screen.getByRole('tablist', { name: 'Match sections' });
    const liveTab = desktopList.querySelector('#tab-live') as HTMLButtonElement;
    liveTab.focus();

    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('predict');

    rerender(<MatchTabBar activeTab="predict" onChange={onChange} />);
    await user.keyboard('{End}');
    expect(onChange).toHaveBeenLastCalledWith('ask');

    rerender(<MatchTabBar activeTab="ask" onChange={onChange} />);
    await user.keyboard('{Home}');
    expect(onChange).toHaveBeenLastCalledWith('live');

    rerender(<MatchTabBar activeTab="live" onChange={onChange} />);
    await user.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('ask');
  });

  it('skip link points to #main-content and Enter submits chat message', async () => {
    const user = userEvent.setup();
    const appRender = render(<App />);
    const skip = screen.getByRole('link', { name: /skip to content/i });
    expect(skip.getAttribute('href')).toBe('#main-content');
    expect(document.getElementById('main-content')).not.toBeNull();
    appRender.unmount();

    const chatRender = render(
      <main>
        <ChatTab matchId="demo" user={fanUser} liveMessages={[]} reconnectSignal={0} onGoAuth={() => {}} />
      </main>
    );
    await waitFor(() => expect(chatRender.container.textContent).toContain('Great shot!'));
    const input = chatRender.getByRole('textbox');
    await user.type(input, 'Nice six!{Enter}');
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/api/matches/demo/chat',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });
});
