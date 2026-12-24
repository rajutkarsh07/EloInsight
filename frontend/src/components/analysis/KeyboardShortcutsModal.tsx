import { useId } from 'react';
import { Keyboard, X } from 'lucide-react';
import { Dialog } from '../Dialog';

// The viewer opens this with ? / h, so those keys close it again too.
const CLOSE_KEYS = ['Escape', '?', 'h', 'H'];

// Keyboard shortcuts help shown from the analysis viewer.
export const KeyboardShortcutsModal = ({ onClose }: { onClose: () => void }) => {
    const titleId = useId();
    return (
        <Dialog
            onClose={onClose}
            labelledBy={titleId}
            closeKeys={CLOSE_KEYS}
            className="bg-zinc-900 rounded-2xl border border-zinc-700 shadow-2xl max-w-md w-full max-h-[80vh] overflow-y-auto"
        >
            <div className="flex items-center justify-between p-4 border-b border-zinc-800">
                <div className="flex items-center gap-2">
                    <Keyboard className="h-5 w-5 text-blue-400" aria-hidden="true" />
                    <h2 id={titleId} className="text-lg font-semibold text-white">Keyboard Shortcuts</h2>
                </div>
                <button
                    onClick={() => onClose()}
                    className="p-1.5 rounded-lg hover:bg-zinc-800 transition-colors"
                    aria-label="Close"
                >
                    <X className="h-5 w-5 text-zinc-400" />
                </button>
            </div>
            
            <div className="p-4 space-y-4">
                {/* Navigation */}
                <div>
                    <h3 className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">Navigation</h3>
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Previous move</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">←</kbd>
                        </div>
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Next move</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">→</kbd>
                        </div>
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Go to start</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">Home</kbd>
                        </div>
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Go to end</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">End</kbd>
                        </div>
                    </div>
                </div>

                {/* Playback */}
                <div>
                    <h3 className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">Playback</h3>
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Play/Pause auto-play</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">Space</kbd>
                        </div>
                    </div>
                </div>

                {/* Board */}
                <div>
                    <h3 className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">Board</h3>
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Flip board</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">F</kbd>
                        </div>
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Copy FEN</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">C</kbd>
                        </div>
                    </div>
                </div>

                {/* Other */}
                <div>
                    <h3 className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">Other</h3>
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Toggle sound</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">M</kbd>
                        </div>
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Show shortcuts</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">?</kbd>
                        </div>
                        <div className="flex items-center justify-between py-1.5 px-2 rounded-lg bg-zinc-800/50">
                            <span className="text-sm text-zinc-300">Exit exploration / Close</span>
                            <kbd className="px-2 py-0.5 rounded bg-zinc-700 text-xs font-mono text-zinc-300">Esc</kbd>
                        </div>
                    </div>
                </div>
            </div>

            <div className="p-4 border-t border-zinc-800">
                <button
                    onClick={() => onClose()}
                    className="w-full py-2 px-4 bg-blue-600 hover:bg-blue-500 text-white font-medium rounded-lg transition-colors"
                >
                    Got it!
                </button>
            </div>
        </Dialog>
    );
};

export default KeyboardShortcutsModal;
