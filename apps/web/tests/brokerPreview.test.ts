import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrokerModal } from '../app/components/BrokerModal';
import { BrokerExecuteConfirmModalContent } from '../app/components/BrokerExecuteConfirmModal';

test('LTC confirmation shows the selected connector, exact terms and simulation status', () => {
  const html = renderToStaticMarkup(createElement(BrokerExecuteConfirmModalContent, {
    preview: {
      id: 'test', symbol: 'LTC', broker: 'COINBASE', side: 'SELL', isSimulated: true,
      executionMode: 'PAPER', entryPrice: 100, stopLoss: 105.001, takeProfit: 70,
      maxQuantity: 1.25, riskRewardRatio: 6, confirmationId: 'confirmation',
    },
    submitting: false, onConfirm() {}, onClose() {},
  }));
  assert.match(html, /COINBASE/);
  assert.match(html, /SELL/);
  assert.match(html, /105\.001/);
  assert.match(html, /Simulated fill/);
  assert.doesNotMatch(html, /ALPACA/);
});

test('configured simulated Coinbase and unavailable Alpaca accounts never report connected balances', () => {
  const account = { currency: 'USD', accountId: 'test', cash: 15000, portfolioValue: 15000,
    buyingPower: 15000, isLive: false, isConfigured: true };
  const html = renderToStaticMarkup(createElement(BrokerModal, {
    isOpen: true, onClose() {},
    brokerStatus: {
      anyConfigured: true, defaultEquitiesBroker: 'ALPACA', defaultCryptoBroker: 'COINBASE',
      coinbase: { ...account, broker: 'COINBASE', status: 'SIMULATED', isSimulated: true },
      alpaca: { ...account, broker: 'ALPACA', status: 'DEGRADED', isSimulated: false },
    },
  }));
  assert.match(html, /Simulated \(PAPER\)/);
  assert.match(html, /Account unavailable/);
  assert.doesNotMatch(html, /15,000|15000|PAPER Connected|LIVE Connected/);
});
