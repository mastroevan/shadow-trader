import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';
import {
  getLoginErrorMessage,
  isAllowedSignIn,
  sanitizeCallbackUrl,
} from '../authAllowlist';
import { getSafeExternalUrl } from '../app/utils/formatters';
import { Modal } from '../app/components/ui/Modal';
import { Toast } from '../app/components/ui/Toast';
import { WatchlistThesisModal } from '../app/components/WatchlistThesisModal';

describe('TASK-P2-03 web auth, URL safety, and accessibility', () => {
  it('requires verified email for Google OAuth sign-ins while preserving GitHub allowlist', () => {
    const allowed = 'trader@example.com';
    assert.equal(
      isAllowedSignIn({ provider: 'google', email: 'trader@example.com', emailVerified: true, configured: allowed }),
      true
    );
    assert.equal(
      isAllowedSignIn({ provider: 'google', email: 'trader@example.com', emailVerified: false, configured: allowed }),
      false
    );
    assert.equal(
      isAllowedSignIn({ provider: 'google', email: 'trader@example.com', emailVerified: undefined, configured: allowed }),
      false
    );
    assert.equal(
      isAllowedSignIn({ provider: 'github', email: 'trader@example.com', configured: allowed }),
      true
    );
    assert.equal(
      isAllowedSignIn({ provider: 'github', email: 'other@example.com', configured: allowed }),
      false
    );
  });

  it('sanitizes login callbackUrl to safe internal paths and maps auth errors', () => {
    assert.equal(sanitizeCallbackUrl('/'), '/');
    assert.equal(sanitizeCallbackUrl('/?symbol=NVDA'), '/?symbol=NVDA');
    assert.equal(sanitizeCallbackUrl('https://evil.example/steal'), '/');
    assert.equal(sanitizeCallbackUrl('//evil.example/steal'), '/');
    assert.equal(sanitizeCallbackUrl('/\\evil.example'), '/');
    assert.equal(sanitizeCallbackUrl('/login?error=AccessDenied'), '/');
    assert.equal(sanitizeCallbackUrl('javascript:alert(1)'), '/');

    assert.match(getLoginErrorMessage('AccessDenied') ?? '', /not authorized/i);
    assert.match(getLoginErrorMessage('OAuthCallback') ?? '', /callback failed/i);
    assert.equal(getLoginErrorMessage(undefined), null);
  });

  it('allows only http and https external news URLs and refuses javascript/data links', () => {
    assert.equal(getSafeExternalUrl('https://reuters.com/story'), 'https://reuters.com/story');
    assert.equal(getSafeExternalUrl('http://example.com/news'), 'http://example.com/news');
    assert.equal(getSafeExternalUrl('javascript:alert(1)'), undefined);
    assert.equal(getSafeExternalUrl('data:text/html,<script>alert(1)</script>'), undefined);
    assert.equal(getSafeExternalUrl(''), undefined);

    const html = renderToStaticMarkup(
      createElement(WatchlistThesisModal, {
        entry: {
          id: 'w1',
          symbol: 'NVDA',
          direction: 'BULLISH',
          suggestedAction: 'WATCH',
          confidenceScore: 0.85,
          startPrice: 120,
          thesis: 'Breakout thesis',
          entryTrigger: 'Above $121',
          invalidation: 'Below $115',
          watchConditions: ['Hold VWAP'],
          timeHorizon: '1W',
          status: 'Watching',
          news: [
            { headline: 'Safe Headline', source: 'Reuters', url: 'https://reuters.com/a' },
            { headline: 'Unsafe Headline', source: 'Evil', url: 'javascript:alert(1)' },
          ],
          createdAt: '2026-12-15T00:00:00Z',
          updatedAt: '2026-12-15T00:00:00Z',
        },
        onClose() {},
      })
    );
    assert.match(html, /href="https:\/\/reuters\.com\/a"/);
    assert.match(html, /Unsafe Headline/);
    assert.doesNotMatch(html, /javascript:/i);
  });

  it('renders native dialog semantics with preventDismiss closedby=none and live-region Toasts', () => {
    const dialogHtml = renderToStaticMarkup(
      createElement(
        Modal,
        { open: true, onClose() {}, ariaLabel: 'Confirm order', preventDismiss: true },
        createElement('p', null, 'Submitting...')
      )
    );
    assert.match(dialogHtml, /<dialog[^>]*aria-label="Confirm order"/);
    assert.match(dialogHtml, /closedby="none"/);
    assert.doesNotMatch(dialogHtml, /role="dialog"|aria-modal/);

    const warnToast = renderToStaticMarkup(
      createElement(Toast, {
        toast: { id: 1, type: 'warning', title: 'Warning', body: 'Gate rejected' },
        onClose() {},
      })
    );
    assert.match(warnToast, /role="alert"/);
    assert.match(warnToast, /aria-live="assertive"/);

    const okToast = renderToStaticMarkup(
      createElement(Toast, {
        toast: { id: 2, type: 'success', title: 'Saved', body: 'Added to watchlist' },
        onClose() {},
      })
    );
    assert.match(okToast, /role="status"/);
    assert.match(okToast, /aria-live="polite"/);
  });
});
