import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { AnalysisDetailsModal } from '../app/components/AnalysisDetailsModal';
import { BacktestModal } from '../app/components/BacktestModal';
import { BrokerExecuteConfirmModalContent } from '../app/components/BrokerExecuteConfirmModal';
import { BrokerModal } from '../app/components/BrokerModal';
import { ModelCompareModal } from '../app/components/ModelCompareModal';
import { PendingConfirmationModal } from '../app/components/PendingConfirmationModal';
import { WatchlistThesisModal } from '../app/components/WatchlistThesisModal';

const entry = { id: 'test', gateStatus: 'APPROVED', symbol: 'TEST', direction: 'BULLISH', watchConditions: [] };
const preview = { symbol: 'TEST', maxQuantity: 2, entryPrice: 10, stopLoss: 9,
  takeProfit: 12, broker: 'ALPACA', side: 'BUY', executionMode: 'PAPER' };
const dialogs = [
  AnalysisDetailsModal, BacktestModal, BrokerExecuteConfirmModalContent, BrokerModal,
  ModelCompareModal, PendingConfirmationModal, WatchlistThesisModal,
];

function Fixture() {
  const [index, setIndex] = useState(null);
  const [updating, setUpdating] = useState(false);
  const Dialog = dialogs[index];
  return <>
    {dialogs.map((_, i) => <button key={i} onClick={() => setIndex(i)}>Open {i}</button>)}
    <label><input type="checkbox" checked={updating}
      onChange={event => setUpdating(event.target.checked)} />Updating</label>
    {Dialog && <Dialog open isOpen entry={entry} symbol="TEST" preview={preview} quantity="1" updating={updating}
      result={{}} signals={[]} news={[]} onClose={() => setIndex(null)} />}
  </>;
}

createRoot(document.getElementById('root')).render(<Fixture />);
