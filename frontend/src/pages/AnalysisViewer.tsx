import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { RotateCw, AlertTriangle, XCircle, MinusCircle, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Star, Zap, Check, ArrowLeft, Target, BookOpen, RefreshCw, Undo2, FlaskConical, Loader2, ChevronDown, TrendingUp, Copy, CheckCircle, Crosshair, Clock, Play, Pause, Volume2, VolumeX, Keyboard, Lightbulb, PlayCircle, Sparkles } from 'lucide-react';
import ChessBoardViewer from '../components/chess/ChessBoardViewer';
import { Chess } from 'chess.js';
import { apiClient } from '../services/apiClient';
import { cn } from '../lib/utils';
import { useAuth } from '../contexts/AuthContext';
import type { ExplorationEvaluation, FullAnalysis, MoveAnalysis, ServerKeyMoment, WinProbability } from '../types/analysis';
import { EQUAL_WIN_PROBABILITY, STARTING_FEN, evalBarPercent, fenBeforeMove, moveWhiteEval, moverOf, sideToMove, toWhitePerspective } from '../lib/analysis/evaluation';
import type { WhiteEval } from '../lib/analysis/evaluation';
import ReviewGraph from '../components/analysis/ReviewGraph';
import KeyboardShortcutsModal from '../components/analysis/KeyboardShortcutsModal';
import { extractDestinationSquare, findSourceSquare } from '../lib/analysis/boardSquares';
import AiCoachPanel from '../components/coach/AiCoachPanel';
import { useCoachGame } from '../hooks/useCoachGame';
import { useMoveExplanation } from '../hooks/useMoveExplanation';
import { hasCoachContent } from '../lib/coach/coachOverview';
import type { ExplanationKind } from '../types/coach';

const AnalysisViewer = () => {
    const { gameId } = useParams();
    const navigate = useNavigate();
    const { user } = useAuth();
    const [analysis, setAnalysis] = useState<FullAnalysis | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [currentMoveIndex, setCurrentMoveIndex] = useState(0);
    const [boardOrientation, setBoardOrientation] = useState<'white' | 'black'>('white');

    // Exploration mode state
    const [isExplorationMode, setIsExplorationMode] = useState(false);
    const [explorationStartIndex, setExplorationStartIndex] = useState<number | null>(null);
    const [explorationFen, setExplorationFen] = useState<string | null>(null);
    const [explorationLastMove, setExplorationLastMove] = useState<string | null>(null);
    const [explorationEval, setExplorationEval] = useState<ExplorationEvaluation>({
        evaluation: null,
        mateIn: null,
        bestMove: null,
        bestMoveUci: null,
        loading: false,
        winProbability: null,
    });
    const explorationAbortRef = useRef<AbortController | null>(null);

    // Move quality filter state - which category is expanded
    const [expandedQualityCategory, setExpandedQualityCategory] = useState<string | null>(null);

    // Copy FEN feedback state
    const [fenCopied, setFenCopied] = useState(false);

    // Auto-play state
    const [isAutoPlaying, setIsAutoPlaying] = useState(false);
    const [autoPlaySpeed, setAutoPlaySpeed] = useState(1500); // ms per move
    const autoPlayRef = useRef<ReturnType<typeof setInterval> | null>(null);

    // Sound state
    const [soundEnabled, setSoundEnabled] = useState(true);

    // Keyboard shortcuts panel
    const [showShortcuts, setShowShortcuts] = useState(false);

    // AI coach: explanations of key moments, written from the stored Stockfish analysis
    const [coachKind, setCoachKind] = useState<ExplanationKind>('standard');
    const { overview: coachOverview, applyQuota, markQuotaExhausted } = useCoachGame(gameId);
    const coach = useMoveExplanation({
        gameId,
        moveIndex: currentMoveIndex,
        kind: coachKind,
        moments: coachOverview.status === 'ready' ? coachOverview.moments : undefined,
        onQuota: applyQuota,
        onQuotaExhausted: markQuotaExhausted,
    });

    // Determine which color the user played as
    const getUserColor = useCallback((gameData: FullAnalysis): 'white' | 'black' => {
        if (!user) return 'white';

        const whitePlayer = gameData.game.whitePlayer.toLowerCase();
        const blackPlayer = gameData.game.blackPlayer.toLowerCase();

        // Check against user's chess platform usernames
        const usernames = [
            user.username?.toLowerCase(),
            user.chessComUsername?.toLowerCase(),
            user.lichessUsername?.toLowerCase(),
        ].filter(Boolean);

        for (const username of usernames) {
            if (username && blackPlayer.includes(username)) return 'black';
            if (username && whitePlayer.includes(username)) return 'white';
        }

        return 'white'; // Default to white perspective
    }, [user]);

    const flipBoard = useCallback(() => {
        setBoardOrientation(prev => prev === 'white' ? 'black' : 'white');
    }, []);

    // Reset exploration mode and return to original game position
    const resetExploration = useCallback(() => {
        // Cancel any pending analysis request
        if (explorationAbortRef.current) {
            explorationAbortRef.current.abort();
            explorationAbortRef.current = null;
        }

        setIsExplorationMode(false);
        setExplorationStartIndex(null);
        setExplorationFen(null);
        setExplorationLastMove(null);
        setExplorationEval({
            evaluation: null,
            mateIn: null,
            bestMove: null,
            bestMoveUci: null,
            loading: false,
            winProbability: null,
        });
    }, []);

    // Handle manual move in exploration mode
    const handleExplorationMove = useCallback(async (move: {
        from: string;
        to: string;
        promotion?: string;
        fen: string;
        san: string
    }) => {
        // If not already in exploration mode, start it
        if (!isExplorationMode) {
            setIsExplorationMode(true);
            setExplorationStartIndex(currentMoveIndex);
        }

        // Update exploration FEN and last move
        setExplorationFen(move.fen);
        setExplorationLastMove(move.from + move.to);

        // Cancel any pending analysis request
        if (explorationAbortRef.current) {
            explorationAbortRef.current.abort();
        }
        explorationAbortRef.current = new AbortController();

        // Set loading state
        setExplorationEval(prev => ({
            ...prev,
            loading: true,
            bestMove: null,
            bestMoveUci: null,
        }));

        try {
            // Call the position analysis API
            const response = await apiClient.post<{
                fen: string;
                depth: number;
                evaluation: {
                    centipawns?: number;
                    mateIn?: number;
                    isMate: boolean;
                };
                bestMove: string;
                pv: string[];
                evaluationWhite?: number | null;
                mateInWhite?: number | null;
                winProbability?: WinProbability;
            }>('/analysis/position', {
                fen: move.fen,
                depth: 18, // Good balance of speed and accuracy
                multiPv: 1,
                timeoutMs: 10000,
            });

            // Check if this request was aborted
            if (explorationAbortRef.current?.signal.aborted) {
                return;
            }

            // Parse the best move UCI from PV if available
            let bestMoveUci = null;
            if (response.pv && response.pv.length > 0) {
                // PV contains UCI moves like "e2e4"
                bestMoveUci = response.pv[0];
            }

            // The API sends the score from white's perspective; older API
            // versions only sent it relative to the side to move.
            const white = response.evaluationWhite !== undefined || response.mateInWhite !== undefined
                ? { evaluation: response.evaluationWhite ?? null, mateIn: response.mateInWhite ?? null }
                : toWhitePerspective(move.fen, response.evaluation.centipawns ?? null, response.evaluation.mateIn ?? null);
            const evaluation = white.evaluation;
            const mateIn = white.mateIn;

            setExplorationEval({
                evaluation,
                mateIn,
                bestMove: response.bestMove,
                bestMoveUci,
                loading: false,
                winProbability: response.winProbability ?? null,
            });
        } catch (err) {
            console.error('Failed to analyze exploration position:', err);
            // Check if this was an abort
            if (err instanceof Error && err.name === 'AbortError') {
                return;
            }
            setExplorationEval(prev => ({
                ...prev,
                loading: false,
            }));
        }
    }, [isExplorationMode, currentMoveIndex]);

    // Reset exploration when navigating to different moves in the original game
    const goToMoveWithReset = useCallback((index: number) => {
        if (isExplorationMode) {
            resetExploration();
        }
        if (!analysis) return;
        const maxIndex = analysis.moves.length;
        setCurrentMoveIndex(Math.max(0, Math.min(index, maxIndex)));
    }, [analysis, isExplorationMode, resetExploration]);

    // Play the best move instead of the played move (enters exploration mode)
    const playBestMove = useCallback(() => {
        if (!analysis || currentMoveIndex === 0) return;

        const currentMove = analysis.moves[currentMoveIndex - 1];
        const bestMoveUci = currentMove.bestMoveUci;
        
        if (!bestMoveUci || bestMoveUci.length < 4) return;

        // Get the FEN before this move was played
        const fenBefore = fenBeforeMove(analysis.moves, currentMoveIndex - 1);

        try {
            const chess = new Chess(fenBefore);
            
            // Parse the UCI move
            const from = bestMoveUci.slice(0, 2);
            const to = bestMoveUci.slice(2, 4);
            const promotion = bestMoveUci.length > 4 ? bestMoveUci[4] : undefined;

            // Make the move
            const move = chess.move({ from, to, promotion });
            
            if (move) {
                handleExplorationMove({
                    from,
                    to,
                    promotion,
                    fen: chess.fen(),
                    san: move.san,
                });
            }
        } catch (error) {
            console.error('Failed to play best move:', error);
        }
    }, [analysis, currentMoveIndex, handleExplorationMove]);

    useEffect(() => {
        const fetchAnalysis = async () => {
            try {
                setLoading(true);
                const data = await apiClient.get<FullAnalysis>(`/analysis/game/${gameId}`);

                if (data.status === 'not_analyzed') {
                    setError('This game has not been analyzed yet.');
                    return;
                }

                setAnalysis(data);

                // Auto-orient board based on which color user played
                const userColor = getUserColor(data);
                setBoardOrientation(userColor);

                // Debug: Log data used for Review Graph
                // console.log('📊 Review Graph Data:', {
                //     totalMoves: data.moves.length,
                //     sampleMoves: data.moves.slice(0, 5).map(m => ({
                //         halfMove: m.halfMove,
                //         playedMove: m.playedMove,
                //         evaluation: m.evaluation,
                //         mateIn: m.mateIn,
                //         classification: m.classification,
                //     })),
                //     allEvaluations: data.moves.map(m => m.evaluation),
                // });
            } catch (err) {
                console.error('Error fetching analysis:', err);
                setError('Failed to load analysis');
            } finally {
                setLoading(false);
            }
        };

        if (gameId) {
            fetchAnalysis();
        }
    }, [gameId, getUserColor]);


    const currentFen = useMemo(() => {
        // Games imported from a custom position start from that position
        const startingFen = analysis?.moves[0]?.fenBefore || STARTING_FEN;

        // If in exploration mode, use the exploration FEN
        if (isExplorationMode && explorationFen) {
            return explorationFen;
        }

        if (!analysis || currentMoveIndex === 0) return startingFen;

        const move = analysis.moves[currentMoveIndex - 1];
        const fen = move?.fen;

        if (fen && typeof fen === 'string' && fen.trim().length > 0) {
            return fen;
        }

        // Fallback: if FEN is not available, keep the starting position
        console.warn('FEN not available for move', currentMoveIndex);
        return startingFen;
    }, [analysis, currentMoveIndex, isExplorationMode, explorationFen]);

    // Copy FEN to clipboard
    const copyFenToClipboard = useCallback(() => {
        if (currentFen) {
            navigator.clipboard.writeText(currentFen).then(() => {
                setFenCopied(true);
                setTimeout(() => setFenCopied(false), 2000);
            });
        }
    }, [currentFen]);

    // Win probability of the displayed position, as computed by the API
    const currentWinProbability = useMemo((): WinProbability => {
        if (isExplorationMode) {
            return explorationEval.winProbability ?? EQUAL_WIN_PROBABILITY;
        }
        if (!analysis || currentMoveIndex === 0) return EQUAL_WIN_PROBABILITY;
        return analysis.moves[currentMoveIndex - 1]?.winProbability ?? EQUAL_WIN_PROBABILITY;
    }, [analysis, currentMoveIndex, isExplorationMode, explorationEval.winProbability]);

    // Key moments (biggest evaluation swings), computed by the API
    const keyMoments = useMemo(() => {
        if (!analysis?.insights) return [];
        return analysis.insights.keyMoments
            .map((moment: ServerKeyMoment) => ({ ...moment, move: analysis.moves[moment.moveIndex - 1] }))
            .filter((moment): moment is ServerKeyMoment & { move: MoveAnalysis } => moment.move !== undefined);
    }, [analysis]);

    // Time Analysis - calculate time stats for each player
    const timeAnalysis = useMemo(() => {
        if (!analysis) return null;
        
        const whiteTimes: number[] = [];
        const blackTimes: number[] = [];
        
        analysis.moves.forEach((move) => {
            if (move.timeSpent && move.timeSpent > 0) {
                if (moverOf(move) === 'white') {
                    whiteTimes.push(move.timeSpent);
                } else {
                    blackTimes.push(move.timeSpent);
                }
            }
        });
        
        // If no time data available, return null
        if (whiteTimes.length === 0 && blackTimes.length === 0) {
            return null;
        }
        
        const calcStats = (times: number[]) => {
            if (times.length === 0) return { avg: 0, max: 0, min: 0, total: 0 };
            const total = times.reduce((a, b) => a + b, 0);
            return {
                avg: total / times.length,
                max: Math.max(...times),
                min: Math.min(...times),
                total,
            };
        };
        
        return {
            white: calcStats(whiteTimes),
            black: calcStats(blackTimes),
            hasData: whiteTimes.length > 0 || blackTimes.length > 0,
            moveTimeData: analysis.moves.map((move, idx) => ({
                moveIndex: idx + 1,
                time: move.timeSpent || 0,
                isWhite: moverOf(move) === 'white',
                playedMove: move.playedMove,
            })),
        };
    }, [analysis]);

    // Format milliseconds to readable time
    const formatTime = (ms: number): string => {
        if (ms < 1000) return `${ms}ms`;
        const seconds = ms / 1000;
        if (seconds < 60) return `${seconds.toFixed(1)}s`;
        const minutes = Math.floor(seconds / 60);
        const remainingSeconds = Math.floor(seconds % 60);
        return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
    };

    // Phase Breakdown - stats by game phase, computed by the API
    const phaseBreakdown = analysis?.insights?.phaseBreakdown ?? null;

    // Suggested Focus Areas for the user's side, computed by the API
    const suggestedFocusAreas = useMemo(() => {
        if (!analysis?.insights) return [];
        return analysis.insights.focusAreas[getUserColor(analysis)] ?? [];
    }, [analysis, getUserColor]);

    // Play move sound
    const playMoveSound = useCallback((classification: string, isCapture: boolean, isCheck: boolean) => {
        if (!soundEnabled) return;

        // Create audio context for sounds
        try {
            const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
            const audioContext = new AudioContextClass();
            const oscillator = audioContext.createOscillator();
            const gainNode = audioContext.createGain();

            oscillator.connect(gainNode);
            gainNode.connect(audioContext.destination);

            // Different sounds for different move types
            if (classification === 'blunder') {
                oscillator.frequency.value = 200; // Low frequency for blunder
                gainNode.gain.value = 0.3;
            } else if (classification === 'brilliant') {
                oscillator.frequency.value = 800; // High frequency for brilliant
                gainNode.gain.value = 0.2;
            } else if (isCheck) {
                oscillator.frequency.value = 600;
                gainNode.gain.value = 0.15;
            } else if (isCapture) {
                oscillator.frequency.value = 400;
                gainNode.gain.value = 0.1;
            } else {
                oscillator.frequency.value = 300; // Normal move
                gainNode.gain.value = 0.08;
            }

            oscillator.type = 'sine';
            oscillator.start();
            gainNode.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.1);
            oscillator.stop(audioContext.currentTime + 0.1);
        } catch {
            // Audio not supported
        }
    }, [soundEnabled]);

    // Auto-play logic
    const startAutoPlay = useCallback(() => {
        if (!analysis) return;
        setIsAutoPlaying(true);
    }, [analysis]);

    const stopAutoPlay = useCallback(() => {
        setIsAutoPlaying(false);
        if (autoPlayRef.current) {
            clearInterval(autoPlayRef.current);
            autoPlayRef.current = null;
        }
    }, []);

    const toggleAutoPlay = useCallback(() => {
        if (isAutoPlaying) {
            stopAutoPlay();
        } else {
            startAutoPlay();
        }
    }, [isAutoPlaying, startAutoPlay, stopAutoPlay]);

    // Auto-play effect
    useEffect(() => {
        if (isAutoPlaying && analysis) {
            autoPlayRef.current = setInterval(() => {
                setCurrentMoveIndex(prev => {
                    if (prev >= analysis.moves.length) {
                        stopAutoPlay();
                        return prev;
                    }
                    return prev + 1;
                });
            }, autoPlaySpeed);
        }

        return () => {
            if (autoPlayRef.current) {
                clearInterval(autoPlayRef.current);
            }
        };
    }, [isAutoPlaying, autoPlaySpeed, analysis, stopAutoPlay]);

    // Play sound on move change
    useEffect(() => {
        if (analysis && currentMoveIndex > 0 && soundEnabled) {
            const move = analysis.moves[currentMoveIndex - 1];
            if (move) {
                const isCapture = move.playedMove.includes('x');
                const isCheck = move.playedMove.includes('+') || move.playedMove.includes('#');
                playMoveSound(move.classification, isCapture, isCheck);
            }
        }
    }, [currentMoveIndex, analysis, soundEnabled, playMoveSound]);

    // Keyboard shortcuts handler
    const handleKeyDown = useCallback((e: KeyboardEvent) => {
        // Don't handle shortcuts if typing in an input
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
            return;
        }

        switch (e.key) {
            case 'ArrowLeft':
                e.preventDefault();
                goToMoveWithReset(currentMoveIndex - 1);
                break;
            case 'ArrowRight':
                e.preventDefault();
                goToMoveWithReset(currentMoveIndex + 1);
                break;
            case 'Home':
                e.preventDefault();
                goToMoveWithReset(0);
                break;
            case 'End':
                e.preventDefault();
                if (analysis) goToMoveWithReset(analysis.moves.length);
                break;
            case 'Escape':
                if (isExplorationMode) {
                    resetExploration();
                } else if (showShortcuts) {
                    setShowShortcuts(false);
                }
                break;
            case '?':
            case 'h':
            case 'H':
                setShowShortcuts(prev => !prev);
                break;
            case ' ': // Space bar
                e.preventDefault();
                toggleAutoPlay();
                break;
            case 'f':
            case 'F':
                flipBoard();
                break;
            case 'm':
            case 'M':
                setSoundEnabled(prev => !prev);
                break;
            case 'c':
            case 'C':
                copyFenToClipboard();
                break;
        }
    }, [currentMoveIndex, goToMoveWithReset, analysis, isExplorationMode, resetExploration, showShortcuts, toggleAutoPlay, flipBoard, copyFenToClipboard]);

    // Keyboard event listener
    useEffect(() => {
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [handleKeyDown]);

    // Valid classification types for the ChessBoardViewer
    type BoardClassification = 'brilliant' | 'great' | 'best' | 'excellent' | 'good' | 'book' | 'normal' | 'inaccuracy' | 'mistake' | 'blunder' | null;

    // Compute current move data for board visualization
    const currentMoveData = useMemo((): {
        bestMove: string | undefined;
        lastMove: string | undefined;
        classification: BoardClassification;
        destinationSquare: string | undefined;
    } => {
        // If in exploration mode, show exploration-specific data
        if (isExplorationMode) {
            return {
                bestMove: explorationEval.bestMoveUci || undefined,
                lastMove: explorationLastMove || undefined,
                classification: null, // No classification for manual moves
                destinationSquare: explorationLastMove ? explorationLastMove.slice(2, 4) : undefined,
            };
        }

        if (!analysis || currentMoveIndex === 0) {
            return {
                bestMove: undefined,
                lastMove: undefined,
                classification: null,
                destinationSquare: undefined,
            };
        }

        const move = analysis.moves[currentMoveIndex - 1];
        if (!move) {
            return {
                bestMove: undefined,
                lastMove: undefined,
                classification: null,
                destinationSquare: undefined,
            };
        }

        // Extract destination square from played move for classification badge placement
        const destinationSquare = extractDestinationSquare(move.playedMove);

        // Map classification string to valid type
        const validClassifications = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'normal', 'inaccuracy', 'mistake', 'blunder'];
        const classification: BoardClassification = validClassifications.includes(move.classification)
            ? (move.classification as BoardClassification)
            : null;

        // Show best move arrow for bad moves (inaccuracy, mistake, blunder)
        // This shows what the player should have played instead
        // For good moves, no arrow is needed since the player already made the right choice
        const shouldShowArrow = ['inaccuracy', 'mistake', 'blunder'].includes(move.classification);
        const bestMoveUci = shouldShowArrow && move.bestMoveUci ? move.bestMoveUci : undefined;

        // Get last move UCI for highlighting the played move squares
        // This shows the source (darker) and destination (lighter) of the last move
        let lastMoveUci = move.playedMoveUci || undefined;

        // If playedMoveUci is not available, derive it by comparing FENs
        if (!lastMoveUci) {
            // Get the FEN before this move (previous position)
            const previousFen = fenBeforeMove(analysis.moves, currentMoveIndex - 1);
            const currentFenVal = move.fen;
            const castlingRow = sideToMove(previousFen) === 'white' ? '1' : '8';

            // Handle castling destination square
            let castlingDestination = destinationSquare;
            if (move.playedMove === 'O-O') {
                // Kingside castling - king goes to g1 or g8
                castlingDestination = 'g' + castlingRow;
            } else if (move.playedMove === 'O-O-O') {
                // Queenside castling - king goes to c1 or c8
                castlingDestination = 'c' + castlingRow;
            }

            // Find source square by comparing FENs
            const sourceSquare = findSourceSquare(previousFen, currentFenVal, castlingDestination, move.playedMove);

            if (sourceSquare && castlingDestination) {
                lastMoveUci = sourceSquare + castlingDestination;
            }
        }

        return {
            bestMove: bestMoveUci,
            lastMove: lastMoveUci,
            classification,
            destinationSquare,
        };
    }, [analysis, currentMoveIndex, isExplorationMode, explorationEval.bestMoveUci, explorationLastMove]);

    const getClassificationIcon = (classification: string) => {
        switch (classification) {
            case 'brilliant': return <Star className="h-4 w-4 text-cyan-400" />;
            case 'great': return <Zap className="h-4 w-4 text-blue-400" />;
            case 'best': return <Check className="h-4 w-4 text-green-400" />;
            case 'good': return <Check className="h-4 w-4 text-green-500/70" />;
            case 'book': return <span className="text-xs text-amber-400">📖</span>;
            case 'inaccuracy': return <MinusCircle className="h-4 w-4 text-yellow-400" />;
            case 'mistake': return <AlertTriangle className="h-4 w-4 text-orange-400" />;
            case 'blunder': return <XCircle className="h-4 w-4 text-red-400" />;
            default: return null;
        }
    };

    const getClassificationColor = (classification: string): string => {
        switch (classification) {
            case 'brilliant': return 'bg-cyan-500/20 border-cyan-500/30 text-cyan-400';
            case 'great': return 'bg-blue-500/20 border-blue-500/30 text-blue-400';
            case 'best': return 'bg-green-500/20 border-green-500/30 text-green-400';
            case 'good': return 'bg-green-500/10 border-green-500/20 text-green-500/70';
            case 'book': return 'bg-amber-500/20 border-amber-500/30 text-amber-400';
            case 'inaccuracy': return 'bg-yellow-500/20 border-yellow-500/30 text-yellow-400';
            case 'mistake': return 'bg-orange-500/20 border-orange-500/30 text-orange-400';
            case 'blunder': return 'bg-red-500/20 border-red-500/30 text-red-400';
            default: return 'bg-zinc-500/10 border-zinc-500/20 text-zinc-400';
        }
    };

    const formatEval = (evaluation: number | null, mateIn: number | null): string => {
        if (mateIn !== null) {
            return mateIn > 0 ? `M${mateIn}` : `M${Math.abs(mateIn)}`;
        }
        if (evaluation === null) return '-';
        const evalPawns = evaluation / 100;
        return evalPawns > 0 ? `+${evalPawns.toFixed(1)}` : evalPawns.toFixed(1);
    };

    const getEvalBarWidth = (e: WhiteEval): number => evalBarPercent(e);

    const getCurrentEval = useCallback(() => {
        // If in exploration mode, return exploration evaluation
        if (isExplorationMode) {
            return {
                evaluation: explorationEval.evaluation ?? 0,
                mateIn: explorationEval.mateIn,
                matedSide: explorationEval.mateIn === 0 && explorationFen ? sideToMove(explorationFen) : null,
                loading: explorationEval.loading,
            };
        }

        if (!analysis || currentMoveIndex === 0) return { evaluation: 0, mateIn: null, matedSide: null, loading: false };
        const move = analysis.moves[currentMoveIndex - 1];
        if (!move) return { evaluation: 0, mateIn: null, matedSide: null, loading: false };

        // White's perspective, as sent by the API
        const white = moveWhiteEval(move);
        return { evaluation: white.evaluation ?? 0, mateIn: white.mateIn, matedSide: white.matedSide, loading: false };
    }, [analysis, currentMoveIndex, isExplorationMode, explorationEval, explorationFen]);

    const formatTimeControl = (tc: string): string => {
        if (!tc || tc === '-') return '-';
        const parts = tc.split('+');
        const baseValue = parseInt(parts[0], 10);
        if (isNaN(baseValue)) return '-';
        const minutes = baseValue >= 60 ? Math.floor(baseValue / 60) : baseValue;
        const increment = parts[1] ? parseInt(parts[1], 10) : 0;
        return `${minutes}+${increment}`;
    };

    const getAccuracyColor = (accuracy: number): string => {
        if (accuracy >= 90) return 'text-emerald-400';
        if (accuracy >= 80) return 'text-green-400';
        if (accuracy >= 70) return 'text-yellow-400';
        if (accuracy >= 60) return 'text-orange-400';
        return 'text-red-400';
    };

    // Get rating color gradient
    const getRatingColorClass = (rating: number): string => {
        if (rating >= 2500) return 'from-amber-300 via-yellow-400 to-amber-300'; // Gold for GM+
        if (rating >= 2200) return 'from-purple-300 to-violet-400'; // Purple for Master
        if (rating >= 1900) return 'from-blue-300 to-cyan-400'; // Blue for Expert
        if (rating >= 1600) return 'from-emerald-300 to-green-400'; // Green for Class A-B
        if (rating >= 1300) return 'from-lime-300 to-green-300'; // Light green
        if (rating >= 1000) return 'from-yellow-300 to-orange-300'; // Yellow-orange
        return 'from-orange-300 to-red-300'; // Orange-red for beginners
    };

    // Get moves filtered by classification category
    const getMovesByClassification = useCallback((category: string): Array<{ move: MoveAnalysis; index: number; isWhite: boolean }> => {
        if (!analysis) return [];
        
        const classificationMap: Record<string, string[]> = {
            'brilliant': ['brilliant'],
            'best_good': ['best', 'good', 'great', 'excellent'],
            'inaccuracy': ['inaccuracy'],
            'mistake': ['mistake'],
            'blunder': ['blunder'],
        };
        
        const classifications = classificationMap[category] || [];
        
        return analysis.moves
            .map((move, idx) => ({
                move,
                index: idx + 1, // 1-based index for display
                isWhite: moverOf(move) === 'white',
            }))
            .filter(item => classifications.includes(item.move.classification));
    }, [analysis]);

    // Toggle expanded quality category
    const toggleQualityCategory = useCallback((category: string) => {
        setExpandedQualityCategory(prev => prev === category ? null : category);
    }, []);

    if (loading) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[50vh] gap-4">
                <RotateCw className="animate-spin h-8 w-8 text-primary" />
                <p className="text-muted-foreground">Loading analysis...</p>
            </div>
        );
    }

    if (error || !analysis) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[50vh] gap-4">
                <XCircle className="h-12 w-12 text-destructive" />
                <p className="text-destructive">{error || 'Analysis not found'}</p>
                <button
                    onClick={() => navigate('/analysis')}
                    className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90"
                >
                    <ArrowLeft size={16} />
                    Back to Analysis List
                </button>
            </div>
        );
    }

    const currentEval = getCurrentEval();

    return (
        <div className="space-y-6 max-w-7xl mx-auto">
            {/* Compact Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-2">
                    <button
                        onClick={() => navigate('/analysis')}
                        className="flex items-center gap-1.5 text-sm text-zinc-400 hover:text-white transition-colors"
                    >
                        <ArrowLeft size={14} />
                        Back to Analysis
                    </button>
                    <div className="flex flex-wrap items-center gap-3">
                        <h1 className="text-2xl font-bold tracking-tight">Game Review</h1>
                        <div className="flex items-center gap-2">
                            <span className={cn(
                                "px-2.5 py-1 rounded-md text-xs font-semibold",
                                analysis.game.platform === 'chess.com'
                                    ? "bg-emerald-500/20 text-emerald-400"
                                    : "bg-violet-500/20 text-violet-400"
                            )}>
                                {analysis.game.platform}
                            </span>
                            <span className="px-2.5 py-1 rounded-md text-xs font-semibold bg-zinc-800 text-zinc-300">
                                {formatTimeControl(analysis.game.timeControl)}
                            </span>
                        </div>
                    </div>
                </div>
                <div className="text-right text-xs text-zinc-500">
                    <p>Depth {analysis.analysisDepth} • {analysis.engineVersion}</p>
                    <p>{new Date(analysis.analyzedAt).toLocaleDateString()}</p>
                </div>
            </div>

            {/* Players Bar - Enhanced with clear winner/loser indication */}
            {(() => {
                const result = analysis.game.result;
                const whiteWon = result === '1-0';
                const blackWon = result === '0-1';
                const isDraw = result === '1/2-1/2' || result === '½-½';

                // Determine termination reason from result
                const getTerminationText = () => {
                    if (whiteWon) return 'White wins';
                    if (blackWon) return 'Black wins';
                    if (isDraw) return 'Draw';
                    return 'Game over';
                };

                return (
                    <div className="bg-gradient-to-r from-zinc-900 via-zinc-800/50 to-zinc-900 rounded-xl border border-zinc-700/50 overflow-hidden">
                        {/* Result Banner */}
                        <div className={cn(
                            "px-4 py-2 text-center text-sm font-semibold",
                            whiteWon ? "bg-gradient-to-r from-emerald-500/20 via-emerald-500/10 to-emerald-500/20 text-emerald-400" :
                                blackWon ? "bg-gradient-to-r from-red-500/20 via-red-500/10 to-red-500/20 text-red-400" :
                                    "bg-gradient-to-r from-zinc-500/20 via-zinc-500/10 to-zinc-500/20 text-zinc-400"
                        )}>
                            <span className="flex items-center justify-center gap-2">
                                {whiteWon && <span>🏆</span>}
                                {blackWon && <span>🏆</span>}
                                {isDraw && <span>🤝</span>}
                                {getTerminationText()} • {result}
                            </span>
                        </div>

                        {/* Players */}
                        <div className="p-4">
                            <div className="flex items-center justify-between">
                                {/* White Player */}
                                <div className="flex items-center gap-3">
                                    <div className={cn(
                                        "w-12 h-12 rounded-lg flex items-center justify-center shadow-lg relative",
                                        whiteWon
                                            ? "bg-gradient-to-br from-yellow-200 to-yellow-400 ring-2 ring-yellow-400/50"
                                            : "bg-gradient-to-br from-zinc-100 to-zinc-300"
                                    )}>
                                        <span className="text-zinc-800 font-bold text-xl">♔</span>
                                        {whiteWon && (
                                            <span className="absolute -top-1 -right-1 text-sm">👑</span>
                                        )}
                                    </div>
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <p className={cn(
                                                "font-bold",
                                                whiteWon ? "text-emerald-400" : blackWon ? "text-zinc-400" : "text-white"
                                            )}>
                                                {analysis.game.whitePlayer}
                                            </p>
                                            {whiteWon && (
                                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-emerald-500/20 text-emerald-400">
                                                    WON
                                                </span>
                                            )}
                                            {blackWon && (
                                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-red-500/20 text-red-400">
                                                    LOST
                                                </span>
                                            )}
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <div className={cn(
                                                "text-sm font-bold",
                                                getAccuracyColor(analysis.whiteMetrics.accuracy)
                                            )}>
                                                {analysis.whiteMetrics.accuracy.toFixed(1)}%
                                            </div>
                                            <span className="text-xs text-zinc-500">accuracy</span>
                                        </div>
                                    </div>
                                </div>

                                {/* Result Badge */}
                                <div className="flex flex-col items-center gap-1.5">
                                    <div className={cn(
                                        "px-6 py-3 rounded-xl border shadow-lg",
                                        whiteWon ? "bg-emerald-500/10 border-emerald-500/30" :
                                            blackWon ? "bg-red-500/10 border-red-500/30" :
                                                "bg-zinc-800 border-zinc-700"
                                    )}>
                                        <span className={cn(
                                            "font-bold text-2xl tracking-widest",
                                            whiteWon ? "text-emerald-400" :
                                                blackWon ? "text-red-400" :
                                                    "text-white"
                                        )}>
                                            {result}
                                        </span>
                                    </div>
                                    {analysis.game.openingName && (
                                        <span 
                                            className="text-xs text-zinc-500 max-w-[200px] truncate text-center cursor-help hover:text-zinc-300 transition-colors"
                                            title={analysis.game.openingName}
                                        >
                                            {analysis.game.openingName}
                                        </span>
                                    )}
                                </div>

                                {/* Black Player */}
                                <div className="flex items-center gap-3">
                                    <div className="text-right">
                                        <div className="flex items-center justify-end gap-2">
                                            {blackWon && (
                                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-emerald-500/20 text-emerald-400">
                                                    WON
                                                </span>
                                            )}
                                            {whiteWon && (
                                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-red-500/20 text-red-400">
                                                    LOST
                                                </span>
                                            )}
                                            <p className={cn(
                                                "font-bold",
                                                blackWon ? "text-emerald-400" : whiteWon ? "text-zinc-400" : "text-white"
                                            )}>
                                                {analysis.game.blackPlayer}
                                            </p>
                                        </div>
                                        <div className="flex items-center justify-end gap-2">
                                            <span className="text-xs text-zinc-500">accuracy</span>
                                            <div className={cn(
                                                "text-sm font-bold",
                                                getAccuracyColor(analysis.blackMetrics.accuracy)
                                            )}>
                                                {analysis.blackMetrics.accuracy.toFixed(1)}%
                                            </div>
                                        </div>
                                    </div>
                                    <div className={cn(
                                        "w-12 h-12 rounded-lg flex items-center justify-center shadow-lg border relative",
                                        blackWon
                                            ? "bg-gradient-to-br from-zinc-600 to-zinc-800 ring-2 ring-yellow-400/50 border-yellow-400/30"
                                            : "bg-gradient-to-br from-zinc-700 to-zinc-900 border-zinc-600"
                                    )}>
                                        <span className="text-zinc-200 font-bold text-xl">♚</span>
                                        {blackWon && (
                                            <span className="absolute -top-1 -right-1 text-sm">👑</span>
                                        )}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* Review Graph */}
            <ReviewGraph
                moves={analysis.moves}
                currentIndex={currentMoveIndex}
                onMoveClick={goToMoveWithReset}
            />

            {/* Win Probability + Key Moments Row */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* Win Probability */}
                {(() => {
                    const winProb = currentWinProbability;
                    return (
                        <div className="bg-zinc-900/95 rounded-xl border border-zinc-800/80 p-4">
                            <div className="flex items-center justify-between mb-3">
                                <span className="text-sm font-medium text-zinc-300">Win Probability</span>
                                <span className="text-xs text-zinc-500">
                                    Move {currentMoveIndex}/{analysis.moves.length}
                                </span>
                            </div>
                            <div className="flex items-center gap-3">
                                {/* Probability Bar */}
                                <div className="flex-1 h-6 rounded-lg overflow-hidden flex">
                                    <div 
                                        className="bg-gradient-to-r from-zinc-100 to-zinc-200 transition-all duration-300 flex items-center justify-center"
                                        style={{ width: `${winProb.white}%` }}
                                    >
                                        {winProb.white > 15 && (
                                            <span className="text-xs font-bold text-zinc-800">{winProb.white}%</span>
                                        )}
                                    </div>
                                    {winProb.draw > 5 && (
                                        <div 
                                            className="bg-zinc-500 transition-all duration-300 flex items-center justify-center"
                                            style={{ width: `${winProb.draw}%` }}
                                        >
                                            {winProb.draw > 10 && (
                                                <span className="text-xs font-bold text-white">{winProb.draw}%</span>
                                            )}
                                        </div>
                                    )}
                                    <div 
                                        className="bg-gradient-to-r from-zinc-700 to-zinc-800 transition-all duration-300 flex items-center justify-center flex-1"
                                        style={{ width: `${winProb.black}%` }}
                                    >
                                        {winProb.black > 15 && (
                                            <span className="text-xs font-bold text-zinc-200">{winProb.black}%</span>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <div className="flex justify-between mt-2 text-[10px] text-zinc-500">
                                <span className="flex items-center gap-1">
                                    <span className="w-2 h-2 rounded-sm bg-zinc-200"></span>
                                    White
                                </span>
                                <span className="flex items-center gap-1">
                                    <span className="w-2 h-2 rounded-sm bg-zinc-500"></span>
                                    Draw
                                </span>
                                <span className="flex items-center gap-1">
                                    <span className="w-2 h-2 rounded-sm bg-zinc-700"></span>
                                    Black
                                </span>
                            </div>
                        </div>
                    );
                })()}

                {/* Key Moments */}
                <div className="bg-zinc-900/95 rounded-xl border border-zinc-800/80 p-4">
                    <div className="flex items-center gap-2 mb-3">
                        <Crosshair className="h-4 w-4 text-rose-400" />
                        <span className="text-sm font-medium text-zinc-300">Key Moments</span>
                    </div>
                    {keyMoments.length > 0 ? (
                        <div className="space-y-1.5 max-h-28 overflow-y-auto custom-scrollbar">
                            {keyMoments.map((moment, idx) => (
                                <div key={idx} className="flex items-center gap-1">
                                <button
                                    onClick={() => goToMoveWithReset(moment.moveIndex)}
                                    className={cn(
                                        "flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 rounded-lg text-xs transition-all text-left",
                                        currentMoveIndex === moment.moveIndex
                                            ? "bg-rose-500/20 ring-1 ring-rose-500/50"
                                            : "hover:bg-zinc-800/50"
                                    )}
                                >
                                    <span className={cn(
                                        "w-5 h-5 rounded flex items-center justify-center flex-shrink-0",
                                        moment.type === 'blunder' ? "bg-red-500/20" :
                                        moment.type === 'mistake' ? "bg-orange-500/20" :
                                        moment.type === 'brilliant' ? "bg-cyan-500/20" :
                                        "bg-rose-500/20"
                                    )}>
                                        {moment.type === 'blunder' ? <XCircle className="h-3 w-3 text-red-400" /> :
                                         moment.type === 'mistake' ? <AlertTriangle className="h-3 w-3 text-orange-400" /> :
                                         moment.type === 'brilliant' ? <Star className="h-3 w-3 text-cyan-400" /> :
                                         <Zap className="h-3 w-3 text-rose-400" />}
                                    </span>
                                    <span className="flex-1 text-zinc-400 truncate">{moment.description}</span>
                                    <span className="text-zinc-600 font-mono">#{moment.moveIndex}</span>
                                </button>
                                {hasCoachContent(coachOverview, moment.moveIndex) && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            goToMoveWithReset(moment.moveIndex);
                                            const coachMoment = coachOverview.status === 'ready' ? coachOverview.moments.get(moment.moveIndex) : undefined;
                                            const quotaLeft = coachOverview.status === 'ready' && (coachOverview.quota?.remaining ?? 1) > 0;
                                            if (coachOverview.status === 'ready' && coachOverview.enabled && coachMoment?.explainable && quotaLeft) {
                                                coach.explain(moment.moveIndex, coachKind);
                                            }
                                        }}
                                        aria-label={`Explain move ${moment.moveIndex} with the AI coach`}
                                        title="Explain with the AI coach"
                                        className={cn(
                                            "flex-shrink-0 p-1.5 rounded-lg transition-all hover:bg-violet-500/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                                            coach.entryOf(moment.moveIndex, coachKind).status === 'ready' ? "text-violet-300" : "text-zinc-500 hover:text-violet-300"
                                        )}
                                    >
                                        {coach.entryOf(moment.moveIndex, coachKind).status === 'loading'
                                            ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                                            : <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                                    </button>
                                )}
                                </div>
                            ))}
                        </div>
                    ) : (
                        <p className="text-xs text-zinc-500 text-center py-3">
                            No critical moments detected in this game
                        </p>
                    )}
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                {/* Left Panel: Board & Controls */}
                <div className="lg:col-span-5 space-y-4">
                    {/* Vertical Evaluation Bar + Board */}
                    <div className="flex gap-2">
                        {/* Vertical Eval Bar */}
                        <div className={cn(
                            "w-6 flex-shrink-0 relative rounded-lg overflow-hidden shadow-inner transition-all",
                            isExplorationMode ? "bg-amber-900/50" : "bg-zinc-800"
                        )}>
                            <div
                                className={cn(
                                    "absolute bottom-0 left-0 right-0 transition-all duration-300 ease-out",
                                    isExplorationMode
                                        ? "bg-gradient-to-t from-amber-200 to-amber-100"
                                        : "bg-gradient-to-t from-zinc-100 to-white"
                                )}
                                style={{ height: `${getEvalBarWidth(currentEval)}%` }}
                            />
                            <div className="absolute inset-0 flex items-center justify-center">
                                {currentEval.loading ? (
                                    <Loader2 className="h-3 w-3 animate-spin text-amber-400" />
                                ) : (
                                    <span
                                        className={cn(
                                            "text-[10px] font-bold px-0.5 py-0.5 rounded writing-mode-vertical transform rotate-180",
                                            (currentEval.evaluation ?? 0) >= 0 ? "text-zinc-800" : "text-zinc-200"
                                        )}
                                        style={{ writingMode: 'vertical-rl' }}
                                    >
                                        {formatEval(currentEval.evaluation, currentEval.mateIn)}
                                    </span>
                                )}
                            </div>
                        </div>

                        {/* Chessboard */}
                        <div className={cn(
                            "flex-1 rounded-xl overflow-hidden shadow-2xl border transition-all",
                            isExplorationMode
                                ? "border-amber-500/50 ring-2 ring-amber-500/30"
                                : "border-zinc-700/50"
                        )}>
                            <ChessBoardViewer
                                fen={currentFen}
                                interactive={true}
                                bestMove={currentMoveData.bestMove}
                                lastMove={currentMoveData.lastMove}
                                destinationSquare={currentMoveData.destinationSquare}
                                classification={currentMoveData.classification}
                                boardOrientation={boardOrientation}
                                onMove={handleExplorationMove}
                            />
                        </div>
                    </div>

                    {/* Exploration Mode Indicator */}
                    {isExplorationMode && (
                        <div className="bg-gradient-to-r from-amber-500/20 via-amber-500/10 to-amber-500/20 rounded-xl p-3 border border-amber-500/30">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                    <FlaskConical className="h-4 w-4 text-amber-400" />
                                    <span className="text-sm font-medium text-amber-400">Exploration Mode</span>
                                    <span className="text-xs text-amber-400/70">
                                        (from move {explorationStartIndex})
                                    </span>
                                </div>
                                <button
                                    onClick={resetExploration}
                                    className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-400 rounded-lg text-sm font-medium transition-colors"
                                >
                                    <Undo2 className="h-3.5 w-3.5" />
                                    Reset to Game
                                </button>
                            </div>
                            <p className="text-xs text-amber-400/60 mt-2">
                                Move any piece to analyze alternative lines. Press Esc or click Reset to return.
                            </p>
                        </div>
                    )}

                    {/* Navigation Controls - Two Rows */}
                    <div className="bg-zinc-900/50 rounded-xl p-3 border border-zinc-700/30 space-y-2">
                        {/* Row 1: Move Navigation */}
                        <div className="flex items-center justify-center gap-1.5">
                            <button
                                onClick={flipBoard}
                                className="p-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors"
                                title="Flip board (F)"
                            >
                                <RefreshCw className="h-4 w-4" />
                            </button>

                            <div className="w-px h-6 bg-zinc-700 mx-0.5"></div>

                            <button
                                onClick={() => goToMoveWithReset(0)}
                                className="p-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                                disabled={currentMoveIndex === 0 && !isExplorationMode}
                                title="Go to start (Home)"
                            >
                                <ChevronsLeft className="h-4 w-4" />
                            </button>
                            <button
                                onClick={() => goToMoveWithReset(currentMoveIndex - 1)}
                                className="p-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                                disabled={currentMoveIndex === 0 && !isExplorationMode}
                                title="Previous move (←)"
                            >
                                <ChevronLeft className="h-4 w-4" />
                            </button>
                            <div className={cn(
                                "px-3 py-1.5 rounded-lg min-w-[90px] text-center border text-sm",
                                isExplorationMode
                                    ? "bg-amber-500/10 border-amber-500/30"
                                    : "bg-zinc-800 border-zinc-700/50"
                            )}>
                                <span className="text-zinc-500">Move </span>
                                <span className={cn(
                                    "font-bold tabular-nums",
                                    isExplorationMode ? "text-amber-400" : ""
                                )}>
                                    {isExplorationMode ? `${explorationStartIndex}*` : `${currentMoveIndex}/${analysis.moves.length}`}
                                </span>
                            </div>
                            <button
                                onClick={() => goToMoveWithReset(currentMoveIndex + 1)}
                                className="p-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                                disabled={(currentMoveIndex >= analysis.moves.length && !isExplorationMode)}
                                title="Next move (→)"
                            >
                                <ChevronRight className="h-4 w-4" />
                            </button>
                            <button
                                onClick={() => goToMoveWithReset(analysis.moves.length)}
                                className="p-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                                disabled={(currentMoveIndex >= analysis.moves.length && !isExplorationMode)}
                                title="Go to end (End)"
                            >
                                <ChevronsRight className="h-4 w-4" />
                            </button>
                        </div>

                        {/* Row 2: Tools */}
                        <div className="flex items-center justify-center gap-1.5">
                            {/* Copy FEN Button */}
                            <button
                                onClick={copyFenToClipboard}
                                className={cn(
                                    "p-2 rounded-lg transition-colors flex items-center gap-1.5",
                                    fenCopied
                                        ? "bg-emerald-500/20 text-emerald-400"
                                        : "bg-zinc-800 hover:bg-zinc-700"
                                )}
                                title="Copy FEN (C)"
                            >
                                {fenCopied ? (
                                    <CheckCircle className="h-4 w-4" />
                                ) : (
                                    <Copy className="h-4 w-4" />
                                )}
                            </button>

                            <div className="w-px h-6 bg-zinc-700 mx-0.5"></div>

                            {/* Auto-play Button */}
                            <button
                                onClick={toggleAutoPlay}
                                className={cn(
                                    "p-2 rounded-lg transition-colors",
                                    isAutoPlaying
                                        ? "bg-blue-500/20 text-blue-400"
                                        : "bg-zinc-800 hover:bg-zinc-700"
                                )}
                                title={isAutoPlaying ? "Pause (Space)" : "Auto-play (Space)"}
                            >
                                {isAutoPlaying ? (
                                    <Pause className="h-4 w-4" />
                                ) : (
                                    <Play className="h-4 w-4" />
                                )}
                            </button>

                            {/* Speed Control (only show when auto-playing) */}
                            {isAutoPlaying && (
                                <select
                                    value={autoPlaySpeed}
                                    onChange={(e) => setAutoPlaySpeed(Number(e.target.value))}
                                    className="px-2 py-1 rounded-lg bg-zinc-800 border border-zinc-700 text-xs text-zinc-300 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                >
                                    <option value={500}>0.5s</option>
                                    <option value={1000}>1s</option>
                                    <option value={1500}>1.5s</option>
                                    <option value={2000}>2s</option>
                                    <option value={13000}>3s</option>
                                </select>
                            )}

                            {/* Sound Toggle */}
                            <button
                                onClick={() => setSoundEnabled(prev => !prev)}
                                className={cn(
                                    "p-2 rounded-lg transition-colors",
                                    soundEnabled
                                        ? "bg-zinc-800 hover:bg-zinc-700"
                                        : "bg-zinc-800/50 text-zinc-500"
                                )}
                                title={soundEnabled ? "Mute sounds (M)" : "Enable sounds (M)"}
                            >
                                {soundEnabled ? (
                                    <Volume2 className="h-4 w-4" />
                                ) : (
                                    <VolumeX className="h-4 w-4" />
                                )}
                            </button>

                            {/* Keyboard Shortcuts Button */}
                            <button
                                onClick={() => setShowShortcuts(true)}
                                className="p-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors"
                                title="Keyboard shortcuts (?)"
                            >
                                <Keyboard className="h-4 w-4" />
                            </button>
                        </div>
                    </div>

                    {/* Phase Breakdown - Move Quality by Game Phase */}
                    {phaseBreakdown && (
                        <div className="bg-zinc-900/70 rounded-xl p-4 border border-zinc-700/50 backdrop-blur-sm">
                            <h3 className="text-sm font-semibold text-zinc-400 mb-4 uppercase tracking-wider">Phase Breakdown</h3>
                            
                            <div className="space-y-4">
                                {/* Opening Phase */}
                                {(phaseBreakdown.opening.white.moves > 0 || phaseBreakdown.opening.black.moves > 0) && (
                                    <div className="bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30">
                                        <div className="flex items-center justify-between mb-3">
                                            <span className="text-sm font-medium text-emerald-400">Opening</span>
                                            <span className="text-xs text-zinc-500">Moves 1-10</span>
                                        </div>
                                        {/* White */}
                                        <div className="flex items-center gap-2 mb-2">
                                            <span className="w-4 h-4 rounded bg-zinc-100 flex-shrink-0"></span>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {phaseBreakdown.opening.white.brilliant > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-cyan-500 flex items-center justify-center text-xs font-bold text-white">✦</span>
                                                        <span className="text-sm text-cyan-400 font-medium">{phaseBreakdown.opening.white.brilliant}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.white.best > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-500 flex items-center justify-center text-xs font-bold text-white">✓</span>
                                                        <span className="text-sm text-emerald-400 font-medium">{phaseBreakdown.opening.white.best}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.white.good > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-lime-600 flex items-center justify-center text-xs font-bold text-white">●</span>
                                                        <span className="text-sm text-lime-400 font-medium">{phaseBreakdown.opening.white.good}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.white.book > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-zinc-500 flex items-center justify-center text-[10px]">📖</span>
                                                        <span className="text-sm text-zinc-400 font-medium">{phaseBreakdown.opening.white.book}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.white.inaccuracies > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-yellow-500 flex items-center justify-center text-xs font-bold text-black">?!</span>
                                                        <span className="text-sm text-yellow-400 font-medium">{phaseBreakdown.opening.white.inaccuracies}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.white.mistakes > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-orange-500 flex items-center justify-center text-xs font-bold text-white">?</span>
                                                        <span className="text-sm text-orange-400 font-medium">{phaseBreakdown.opening.white.mistakes}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.white.blunders > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                                        <span className="text-sm text-red-400 font-medium">{phaseBreakdown.opening.white.blunders}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        {/* Black */}
                                        <div className="flex items-center gap-2">
                                            <span className="w-4 h-4 rounded bg-zinc-700 flex-shrink-0"></span>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {phaseBreakdown.opening.black.brilliant > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-cyan-500 flex items-center justify-center text-xs font-bold text-white">✦</span>
                                                        <span className="text-sm text-cyan-400 font-medium">{phaseBreakdown.opening.black.brilliant}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.black.best > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-500 flex items-center justify-center text-xs font-bold text-white">✓</span>
                                                        <span className="text-sm text-emerald-400 font-medium">{phaseBreakdown.opening.black.best}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.black.good > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-lime-600 flex items-center justify-center text-xs font-bold text-white">●</span>
                                                        <span className="text-sm text-lime-400 font-medium">{phaseBreakdown.opening.black.good}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.black.book > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-zinc-500 flex items-center justify-center text-[10px]">📖</span>
                                                        <span className="text-sm text-zinc-400 font-medium">{phaseBreakdown.opening.black.book}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.black.inaccuracies > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-yellow-500 flex items-center justify-center text-xs font-bold text-black">?!</span>
                                                        <span className="text-sm text-yellow-400 font-medium">{phaseBreakdown.opening.black.inaccuracies}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.black.mistakes > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-orange-500 flex items-center justify-center text-xs font-bold text-white">?</span>
                                                        <span className="text-sm text-orange-400 font-medium">{phaseBreakdown.opening.black.mistakes}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.opening.black.blunders > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                                        <span className="text-sm text-red-400 font-medium">{phaseBreakdown.opening.black.blunders}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {/* Middlegame Phase */}
                                {(phaseBreakdown.middlegame.white.moves > 0 || phaseBreakdown.middlegame.black.moves > 0) && (
                                    <div className="bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30">
                                        <div className="flex items-center justify-between mb-3">
                                            <span className="text-sm font-medium text-blue-400">Middlegame</span>
                                            <span className="text-xs text-zinc-500">Moves 11-20</span>
                                        </div>
                                        {/* White */}
                                        <div className="flex items-center gap-2 mb-2">
                                            <span className="w-4 h-4 rounded bg-zinc-100 flex-shrink-0"></span>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {phaseBreakdown.middlegame.white.brilliant > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-cyan-500 flex items-center justify-center text-xs font-bold text-white">✦</span>
                                                        <span className="text-sm text-cyan-400 font-medium">{phaseBreakdown.middlegame.white.brilliant}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.white.best > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-500 flex items-center justify-center text-xs font-bold text-white">✓</span>
                                                        <span className="text-sm text-emerald-400 font-medium">{phaseBreakdown.middlegame.white.best}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.white.good > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-lime-600 flex items-center justify-center text-xs font-bold text-white">●</span>
                                                        <span className="text-sm text-lime-400 font-medium">{phaseBreakdown.middlegame.white.good}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.white.inaccuracies > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-yellow-500 flex items-center justify-center text-xs font-bold text-black">?!</span>
                                                        <span className="text-sm text-yellow-400 font-medium">{phaseBreakdown.middlegame.white.inaccuracies}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.white.mistakes > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-orange-500 flex items-center justify-center text-xs font-bold text-white">?</span>
                                                        <span className="text-sm text-orange-400 font-medium">{phaseBreakdown.middlegame.white.mistakes}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.white.blunders > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                                        <span className="text-sm text-red-400 font-medium">{phaseBreakdown.middlegame.white.blunders}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        {/* Black */}
                                        <div className="flex items-center gap-2">
                                            <span className="w-4 h-4 rounded bg-zinc-700 flex-shrink-0"></span>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {phaseBreakdown.middlegame.black.brilliant > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-cyan-500 flex items-center justify-center text-xs font-bold text-white">✦</span>
                                                        <span className="text-sm text-cyan-400 font-medium">{phaseBreakdown.middlegame.black.brilliant}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.black.best > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-500 flex items-center justify-center text-xs font-bold text-white">✓</span>
                                                        <span className="text-sm text-emerald-400 font-medium">{phaseBreakdown.middlegame.black.best}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.black.good > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-lime-600 flex items-center justify-center text-xs font-bold text-white">●</span>
                                                        <span className="text-sm text-lime-400 font-medium">{phaseBreakdown.middlegame.black.good}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.black.inaccuracies > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-yellow-500 flex items-center justify-center text-xs font-bold text-black">?!</span>
                                                        <span className="text-sm text-yellow-400 font-medium">{phaseBreakdown.middlegame.black.inaccuracies}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.black.mistakes > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-orange-500 flex items-center justify-center text-xs font-bold text-white">?</span>
                                                        <span className="text-sm text-orange-400 font-medium">{phaseBreakdown.middlegame.black.mistakes}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.middlegame.black.blunders > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                                        <span className="text-sm text-red-400 font-medium">{phaseBreakdown.middlegame.black.blunders}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {/* Endgame Phase */}
                                {(phaseBreakdown.endgame.white.moves > 0 || phaseBreakdown.endgame.black.moves > 0) && (
                                    <div className="bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30">
                                        <div className="flex items-center justify-between mb-3">
                                            <span className="text-sm font-medium text-purple-400">Endgame</span>
                                            <span className="text-xs text-zinc-500">Moves 21+</span>
                                        </div>
                                        {/* White */}
                                        <div className="flex items-center gap-2 mb-2">
                                            <span className="w-4 h-4 rounded bg-zinc-100 flex-shrink-0"></span>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {phaseBreakdown.endgame.white.brilliant > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-cyan-500 flex items-center justify-center text-xs font-bold text-white">✦</span>
                                                        <span className="text-sm text-cyan-400 font-medium">{phaseBreakdown.endgame.white.brilliant}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.white.best > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-500 flex items-center justify-center text-xs font-bold text-white">✓</span>
                                                        <span className="text-sm text-emerald-400 font-medium">{phaseBreakdown.endgame.white.best}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.white.good > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-lime-600 flex items-center justify-center text-xs font-bold text-white">●</span>
                                                        <span className="text-sm text-lime-400 font-medium">{phaseBreakdown.endgame.white.good}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.white.inaccuracies > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-yellow-500 flex items-center justify-center text-xs font-bold text-black">?!</span>
                                                        <span className="text-sm text-yellow-400 font-medium">{phaseBreakdown.endgame.white.inaccuracies}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.white.mistakes > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-orange-500 flex items-center justify-center text-xs font-bold text-white">?</span>
                                                        <span className="text-sm text-orange-400 font-medium">{phaseBreakdown.endgame.white.mistakes}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.white.blunders > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                                        <span className="text-sm text-red-400 font-medium">{phaseBreakdown.endgame.white.blunders}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        {/* Black */}
                                        <div className="flex items-center gap-2">
                                            <span className="w-4 h-4 rounded bg-zinc-700 flex-shrink-0"></span>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {phaseBreakdown.endgame.black.brilliant > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-cyan-500 flex items-center justify-center text-xs font-bold text-white">✦</span>
                                                        <span className="text-sm text-cyan-400 font-medium">{phaseBreakdown.endgame.black.brilliant}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.black.best > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-500 flex items-center justify-center text-xs font-bold text-white">✓</span>
                                                        <span className="text-sm text-emerald-400 font-medium">{phaseBreakdown.endgame.black.best}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.black.good > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-lime-600 flex items-center justify-center text-xs font-bold text-white">●</span>
                                                        <span className="text-sm text-lime-400 font-medium">{phaseBreakdown.endgame.black.good}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.black.inaccuracies > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-yellow-500 flex items-center justify-center text-xs font-bold text-black">?!</span>
                                                        <span className="text-sm text-yellow-400 font-medium">{phaseBreakdown.endgame.black.inaccuracies}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.black.mistakes > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-orange-500 flex items-center justify-center text-xs font-bold text-white">?</span>
                                                        <span className="text-sm text-orange-400 font-medium">{phaseBreakdown.endgame.black.mistakes}</span>
                                                    </span>
                                                )}
                                                {phaseBreakdown.endgame.black.blunders > 0 && (
                                                    <span className="flex items-center gap-1">
                                                        <span className="w-5 h-5 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                                        <span className="text-sm text-red-400 font-medium">{phaseBreakdown.endgame.black.blunders}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Legend */}
                            <div className="mt-4 pt-3 border-t border-zinc-700/30">
                                <div className="flex items-center justify-center gap-4 flex-wrap text-xs text-zinc-500">
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-4 h-4 rounded-full bg-cyan-500 flex items-center justify-center text-[10px] font-bold text-white">✦</span>
                                        Brilliant
                                    </span>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-4 h-4 rounded-full bg-emerald-500 flex items-center justify-center text-[10px] font-bold text-white">✓</span>
                                        Best
                                    </span>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-4 h-4 rounded-full bg-lime-600 flex items-center justify-center text-[10px] font-bold text-white">●</span>
                                        Good
                                    </span>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-4 h-4 rounded-full bg-yellow-500 flex items-center justify-center text-[10px] font-bold text-black">?!</span>
                                        Inaccuracy
                                    </span>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-4 h-4 rounded-full bg-orange-500 flex items-center justify-center text-[10px] font-bold text-white">?</span>
                                        Mistake
                                    </span>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-4 h-4 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold text-white">??</span>
                                        Blunder
                                    </span>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* Middle Panel: Current Move Card + Move List */}
                <div className="lg:col-span-4 space-y-4">
                    {/* Current Move Card */}
                    {isExplorationMode ? (
                        /* Exploration Mode Card */
                        <div className="bg-gradient-to-br from-amber-900/30 to-amber-800/20 rounded-xl p-4 border border-amber-500/30 backdrop-blur-sm">
                            <div className="flex items-center justify-between mb-3">
                                <h3 className="text-sm font-semibold text-amber-300 flex items-center gap-2">
                                    <FlaskConical className="h-4 w-4 text-amber-400" />
                                    Exploring Position
                                </h3>
                                {explorationEval.loading && (
                                    <span className="flex items-center gap-1.5 text-xs text-amber-400/70">
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                        Analyzing...
                                    </span>
                                )}
                            </div>

                            <div className="grid grid-cols-2 gap-3">
                                <div className="bg-amber-500/10 rounded-lg p-3 border border-amber-500/20">
                                    <span className="text-xs text-amber-400/70 block mb-1">Position Eval</span>
                                    <span className={cn(
                                        "font-mono font-bold text-lg",
                                        explorationEval.loading ? "text-amber-400/50" :
                                            (currentEval.evaluation ?? 0) >= 0 ? "text-amber-200" : "text-amber-400"
                                    )}>
                                        {explorationEval.loading ? '...' : formatEval(currentEval.evaluation, currentEval.mateIn)}
                                    </span>
                                </div>
                                <div className="bg-amber-500/10 rounded-lg p-3 border border-amber-500/20">
                                    <span className="text-xs text-amber-400/70 block mb-1">Best Move</span>
                                    <span className="font-mono font-bold text-lg text-emerald-400">
                                        {explorationEval.loading ? '...' : (explorationEval.bestMove || '-')}
                                    </span>
                                </div>
                            </div>

                            <p className="text-xs text-amber-400/50 mt-3 pt-3 border-t border-amber-500/20">
                                Continue moving pieces to explore deeper lines
                            </p>
                        </div>
                    ) : currentMoveIndex > 0 && analysis.moves[currentMoveIndex - 1] && (
                        /* Standard Move Card */
                        <div className="bg-gradient-to-br from-zinc-900/80 to-zinc-800/50 rounded-xl p-4 border border-zinc-700/50 backdrop-blur-sm">
                            <div className="flex items-center justify-between mb-3">
                                <h3 className="text-sm font-semibold text-zinc-300 flex items-center gap-2">
                                    <Target className="h-4 w-4 text-blue-400" />
                                    Move {currentMoveIndex}
                                </h3>
                                <span className={cn(
                                    "flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border",
                                    getClassificationColor(analysis.moves[currentMoveIndex - 1].classification)
                                )}>
                                    {getClassificationIcon(analysis.moves[currentMoveIndex - 1].classification)}
                                    {analysis.moves[currentMoveIndex - 1].classification.charAt(0).toUpperCase() +
                                        analysis.moves[currentMoveIndex - 1].classification.slice(1)}
                                </span>
                            </div>

                            <div className="grid grid-cols-2 gap-3">
                                <div className="bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30">
                                    <span className="text-xs text-zinc-500 block mb-1">Played</span>
                                    <span className="font-mono font-bold text-lg text-white">
                                        {analysis.moves[currentMoveIndex - 1].playedMove}
                                    </span>
                                </div>
                                <div className="bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30">
                                    <span className="text-xs text-zinc-500 block mb-1">Best</span>
                                    <span className="font-mono font-bold text-lg text-emerald-400">
                                        {analysis.moves[currentMoveIndex - 1].bestMove}
                                    </span>
                                </div>
                            </div>

                            <div className="flex items-center justify-between mt-3 pt-3 border-t border-zinc-700/30">
                                <div className="flex items-center gap-2">
                                    <span className="text-xs text-zinc-500">Eval:</span>
                                    <span className={cn(
                                        "font-mono font-bold",
                                        (currentEval.evaluation ?? 0) >= 0 ? "text-zinc-200" : "text-zinc-400"
                                    )}>
                                        {formatEval(currentEval.evaluation, currentEval.mateIn)}
                                    </span>
                                </div>
                                {analysis.moves[currentMoveIndex - 1].centipawnLoss !== null &&
                                    analysis.moves[currentMoveIndex - 1].centipawnLoss! > 0 && (
                                        <div className="flex items-center gap-2">
                                            <span className="text-xs text-zinc-500">CP Loss:</span>
                                            <span className="font-mono font-bold text-orange-400">
                                                -{analysis.moves[currentMoveIndex - 1].centipawnLoss}
                                            </span>
                                        </div>
                                    )}
                            </div>

                            {/* Engine Line (PV) */}
                            {analysis.moves[currentMoveIndex - 1].pv && analysis.moves[currentMoveIndex - 1].pv.length > 0 && (
                                <div className="mt-3 pt-3 border-t border-zinc-700/30">
                                    <div className="flex items-center justify-between mb-1.5">
                                        <span className="text-xs text-zinc-500">Best Line:</span>
                                        {/* Play Best Move button - shown when move was not optimal */}
                                        {(analysis.moves[currentMoveIndex - 1].isInaccuracy ||
                                          analysis.moves[currentMoveIndex - 1].isMistake ||
                                          analysis.moves[currentMoveIndex - 1].isBlunder) &&
                                          analysis.moves[currentMoveIndex - 1].bestMoveUci && (
                                            <button
                                                onClick={playBestMove}
                                                className="flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium
                                                         bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 
                                                         border border-emerald-500/30 transition-all"
                                                title="Play the best move instead and explore the line"
                                            >
                                                <PlayCircle className="h-3 w-3" />
                                                Play this
                                            </button>
                                        )}
                                    </div>
                                    <div className="flex flex-wrap gap-1">
                                        {analysis.moves[currentMoveIndex - 1].pv.slice(0, 6).map((move, idx) => (
                                            <span 
                                                key={idx} 
                                                className={cn(
                                                    "px-1.5 py-0.5 rounded text-xs font-mono",
                                                    idx === 0 
                                                        ? "bg-emerald-500/20 text-emerald-400 font-semibold" 
                                                        : "bg-zinc-700/50 text-zinc-400"
                                                )}
                                            >
                                                {move}
                                            </span>
                                        ))}
                                        {analysis.moves[currentMoveIndex - 1].pv.length > 6 && (
                                            <span className="text-xs text-zinc-500">...</span>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* AI Coach (explains key moments of the game, not exploration lines) */}
                    {!isExplorationMode && (
                        <AiCoachPanel
                            overview={coachOverview}
                            moveIndex={currentMoveIndex}
                            kind={coachKind}
                            onKindChange={setCoachKind}
                            entry={coach.entry}
                            entryOfKind={(k) => coach.entryOf(currentMoveIndex, k)}
                            onExplain={() => coach.explain()}
                            onRetry={coach.retry}
                            onCancel={coach.cancel}
                            facts={(() => {
                                const move = currentMoveIndex > 0 ? analysis.moves[currentMoveIndex - 1] : undefined;
                                if (!move) return null;
                                const white = moveWhiteEval(move);
                                return {
                                    played: move.playedMove,
                                    best: move.bestMove,
                                    evaluation: formatEval(white.evaluation, white.mateIn),
                                    centipawnLoss: move.centipawnLoss,
                                };
                            })()}
                            onReload={() => window.location.reload()}
                            onReanalyse={() => navigate('/games')}
                        />
                    )}

                    {/* Move List */}
                    <div className="bg-gradient-to-br from-zinc-900/80 to-zinc-800/50 rounded-xl border border-zinc-700/50 backdrop-blur-sm">
                        <div className="flex items-center gap-2 p-4 border-b border-zinc-700/50">
                            <BookOpen className="h-4 w-4 text-amber-400" />
                            <h3 className="text-sm font-semibold text-zinc-300">Move List</h3>
                            <span className="text-xs text-zinc-500 ml-auto">{analysis.moves.length} moves</span>
                        </div>
                        <div className="max-h-[500px] overflow-y-auto p-2 custom-scrollbar">
                            <div className="space-y-0.5">
                                {Array.from({ length: Math.ceil(analysis.moves.length / 2) }).map((_, rowIndex) => {
                                    const whiteMove = analysis.moves[rowIndex * 2];
                                    const blackMove = analysis.moves[rowIndex * 2 + 1];
                                    const moveNum = rowIndex + 1;

                                    return (
                                        <div key={rowIndex} className="flex items-stretch gap-0.5">
                                            {/* Move number */}
                                            <div className="w-8 flex items-center justify-center text-xs text-zinc-600 font-medium">
                                                {moveNum}.
                                            </div>

                                            {/* White's move */}
                                            <button
                                                onClick={() => goToMoveWithReset(rowIndex * 2 + 1)}
                                                className={cn(
                                                    "flex-1 flex items-center gap-1.5 px-2 py-1.5 rounded text-sm transition-all",
                                                    currentMoveIndex === rowIndex * 2 + 1 && !isExplorationMode
                                                        ? "bg-emerald-500/20 ring-1 ring-emerald-500/50"
                                                        : "hover:bg-zinc-700/50"
                                                )}
                                            >
                                                <span className="w-4 flex-shrink-0">
                                                    {getClassificationIcon(whiteMove?.classification || 'normal')}
                                                </span>
                                                <span className={cn(
                                                    "font-mono text-xs",
                                                    currentMoveIndex === rowIndex * 2 + 1 && !isExplorationMode ? "text-white font-bold" : "text-zinc-300"
                                                )}>
                                                    {whiteMove?.playedMove || '-'}
                                                </span>
                                            </button>

                                            {/* Black's move */}
                                            {blackMove ? (
                                                <button
                                                    onClick={() => goToMoveWithReset(rowIndex * 2 + 2)}
                                                    className={cn(
                                                        "flex-1 flex items-center gap-1.5 px-2 py-1.5 rounded text-sm transition-all",
                                                        currentMoveIndex === rowIndex * 2 + 2 && !isExplorationMode
                                                            ? "bg-emerald-500/20 ring-1 ring-emerald-500/50"
                                                            : "hover:bg-zinc-700/50"
                                                    )}
                                                >
                                                    <span className="w-4 flex-shrink-0">
                                                        {getClassificationIcon(blackMove.classification)}
                                                    </span>
                                                    <span className={cn(
                                                        "font-mono text-xs",
                                                        currentMoveIndex === rowIndex * 2 + 2 && !isExplorationMode ? "text-white font-bold" : "text-zinc-300"
                                                    )}>
                                                        {blackMove.playedMove}
                                                    </span>
                                                </button>
                                            ) : (
                                                <div className="flex-1" />
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    </div>
                </div>

                {/* Right Panel: Metrics */}
                <div className="lg:col-span-3 space-y-4">
                    {/* Move Quality Summary */}
                    <div className="bg-gradient-to-br from-zinc-900/80 to-zinc-800/50 rounded-xl p-4 border border-zinc-700/50 backdrop-blur-sm">
                        <h3 className="text-sm font-semibold text-zinc-300 mb-4">Move Quality</h3>

                        <div className="space-y-1">
                            {/* Brilliant */}
                            {(analysis.whiteMetrics.brilliantMoves > 0 || analysis.blackMetrics.brilliantMoves > 0) && (
                                <div>
                                    <button
                                        onClick={() => toggleQualityCategory('brilliant')}
                                        className={cn(
                                            "w-full flex items-center justify-between py-2 px-2 rounded-lg transition-all",
                                            expandedQualityCategory === 'brilliant'
                                                ? "bg-cyan-500/10 border border-cyan-500/30"
                                                : "hover:bg-zinc-800/50 border border-transparent"
                                        )}
                                    >
                                        <span className="flex items-center gap-2 text-xs">
                                            <Star className="h-3.5 w-3.5 text-cyan-400" />
                                            <span className="text-cyan-400">Brilliant</span>
                                            <ChevronDown className={cn(
                                                "h-3 w-3 text-cyan-400/50 transition-transform",
                                                expandedQualityCategory === 'brilliant' && "rotate-180"
                                            )} />
                                        </span>
                                        <div className="flex items-center gap-3 text-xs font-mono">
                                            <span className="text-zinc-300">{analysis.whiteMetrics.brilliantMoves}</span>
                                            <span className="text-zinc-600">|</span>
                                            <span className="text-zinc-300">{analysis.blackMetrics.brilliantMoves}</span>
                                        </div>
                                    </button>
                                    {expandedQualityCategory === 'brilliant' && (
                                        <div className="mt-1 ml-6 space-y-0.5 max-h-32 overflow-y-auto custom-scrollbar">
                                            {getMovesByClassification('brilliant').map(({ move, index, isWhite }) => (
                                                <button
                                                    key={index}
                                                    onClick={() => goToMoveWithReset(index)}
                                                    className={cn(
                                                        "w-full flex items-center gap-2 px-2 py-1 rounded text-xs transition-all",
                                                        currentMoveIndex === index
                                                            ? "bg-cyan-500/20 text-cyan-300"
                                                            : "hover:bg-zinc-800/50 text-zinc-400"
                                                    )}
                                                >
                                                    <span className={cn("w-2 h-2 rounded", isWhite ? "bg-zinc-200" : "bg-zinc-600")} />
                                                    <span className="text-zinc-500">{Math.ceil(index / 2)}{isWhite ? '.' : '...'}</span>
                                                    <span className="font-mono">{move.playedMove}</span>
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Best/Good */}
                            <div>
                                <button
                                    onClick={() => toggleQualityCategory('best_good')}
                                    className={cn(
                                        "w-full flex items-center justify-between py-2 px-2 rounded-lg transition-all",
                                        expandedQualityCategory === 'best_good'
                                            ? "bg-green-500/10 border border-green-500/30"
                                            : "hover:bg-zinc-800/50 border border-transparent"
                                    )}
                                >
                                    <span className="flex items-center gap-2 text-xs">
                                        <Check className="h-3.5 w-3.5 text-green-400" />
                                        <span className="text-green-400">Best/Good</span>
                                        <ChevronDown className={cn(
                                            "h-3 w-3 text-green-400/50 transition-transform",
                                            expandedQualityCategory === 'best_good' && "rotate-180"
                                        )} />
                                    </span>
                                    <div className="flex items-center gap-3 text-xs font-mono">
                                        <span className="text-zinc-300">{analysis.whiteMetrics.goodMoves}</span>
                                        <span className="text-zinc-600">|</span>
                                        <span className="text-zinc-300">{analysis.blackMetrics.goodMoves}</span>
                                    </div>
                                </button>
                                {expandedQualityCategory === 'best_good' && (
                                    <div className="mt-1 ml-6 space-y-0.5 max-h-32 overflow-y-auto custom-scrollbar">
                                        {getMovesByClassification('best_good').map(({ move, index, isWhite }) => (
                                            <button
                                                key={index}
                                                onClick={() => goToMoveWithReset(index)}
                                                className={cn(
                                                    "w-full flex items-center gap-2 px-2 py-1 rounded text-xs transition-all",
                                                    currentMoveIndex === index
                                                        ? "bg-green-500/20 text-green-300"
                                                        : "hover:bg-zinc-800/50 text-zinc-400"
                                                )}
                                            >
                                                <span className={cn("w-2 h-2 rounded", isWhite ? "bg-zinc-200" : "bg-zinc-600")} />
                                                <span className="text-zinc-500">{Math.ceil(index / 2)}{isWhite ? '.' : '...'}</span>
                                                <span className="font-mono">{move.playedMove}</span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Inaccuracies */}
                            <div>
                                <button
                                    onClick={() => toggleQualityCategory('inaccuracy')}
                                    className={cn(
                                        "w-full flex items-center justify-between py-2 px-2 rounded-lg transition-all",
                                        expandedQualityCategory === 'inaccuracy'
                                            ? "bg-yellow-500/10 border border-yellow-500/30"
                                            : "hover:bg-zinc-800/50 border border-transparent"
                                    )}
                                >
                                    <span className="flex items-center gap-2 text-xs">
                                        <MinusCircle className="h-3.5 w-3.5 text-yellow-400" />
                                        <span className="text-yellow-400">Inaccuracies</span>
                                        <ChevronDown className={cn(
                                            "h-3 w-3 text-yellow-400/50 transition-transform",
                                            expandedQualityCategory === 'inaccuracy' && "rotate-180"
                                        )} />
                                    </span>
                                    <div className="flex items-center gap-3 text-xs font-mono">
                                        <span className="text-zinc-300">{analysis.whiteMetrics.inaccuracies}</span>
                                        <span className="text-zinc-600">|</span>
                                        <span className="text-zinc-300">{analysis.blackMetrics.inaccuracies}</span>
                                    </div>
                                </button>
                                {expandedQualityCategory === 'inaccuracy' && (
                                    <div className="mt-1 ml-6 space-y-0.5 max-h-32 overflow-y-auto custom-scrollbar">
                                        {getMovesByClassification('inaccuracy').map(({ move, index, isWhite }) => (
                                            <button
                                                key={index}
                                                onClick={() => goToMoveWithReset(index)}
                                                className={cn(
                                                    "w-full flex items-center gap-2 px-2 py-1 rounded text-xs transition-all",
                                                    currentMoveIndex === index
                                                        ? "bg-yellow-500/20 text-yellow-300"
                                                        : "hover:bg-zinc-800/50 text-zinc-400"
                                                )}
                                            >
                                                <span className={cn("w-2 h-2 rounded", isWhite ? "bg-zinc-200" : "bg-zinc-600")} />
                                                <span className="text-zinc-500">{Math.ceil(index / 2)}{isWhite ? '.' : '...'}</span>
                                                <span className="font-mono">{move.playedMove}</span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Mistakes */}
                            <div>
                                <button
                                    onClick={() => toggleQualityCategory('mistake')}
                                    className={cn(
                                        "w-full flex items-center justify-between py-2 px-2 rounded-lg transition-all",
                                        expandedQualityCategory === 'mistake'
                                            ? "bg-orange-500/10 border border-orange-500/30"
                                            : "hover:bg-zinc-800/50 border border-transparent"
                                    )}
                                >
                                    <span className="flex items-center gap-2 text-xs">
                                        <AlertTriangle className="h-3.5 w-3.5 text-orange-400" />
                                        <span className="text-orange-400">Mistakes</span>
                                        <ChevronDown className={cn(
                                            "h-3 w-3 text-orange-400/50 transition-transform",
                                            expandedQualityCategory === 'mistake' && "rotate-180"
                                        )} />
                                    </span>
                                    <div className="flex items-center gap-3 text-xs font-mono">
                                        <span className="text-zinc-300">{analysis.whiteMetrics.mistakes}</span>
                                        <span className="text-zinc-600">|</span>
                                        <span className="text-zinc-300">{analysis.blackMetrics.mistakes}</span>
                                    </div>
                                </button>
                                {expandedQualityCategory === 'mistake' && (
                                    <div className="mt-1 ml-6 space-y-0.5 max-h-32 overflow-y-auto custom-scrollbar">
                                        {getMovesByClassification('mistake').map(({ move, index, isWhite }) => (
                                            <button
                                                key={index}
                                                onClick={() => goToMoveWithReset(index)}
                                                className={cn(
                                                    "w-full flex items-center gap-2 px-2 py-1 rounded text-xs transition-all",
                                                    currentMoveIndex === index
                                                        ? "bg-orange-500/20 text-orange-300"
                                                        : "hover:bg-zinc-800/50 text-zinc-400"
                                                )}
                                            >
                                                <span className={cn("w-2 h-2 rounded", isWhite ? "bg-zinc-200" : "bg-zinc-600")} />
                                                <span className="text-zinc-500">{Math.ceil(index / 2)}{isWhite ? '.' : '...'}</span>
                                                <span className="font-mono">{move.playedMove}</span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Blunders */}
                            <div>
                                <button
                                    onClick={() => toggleQualityCategory('blunder')}
                                    className={cn(
                                        "w-full flex items-center justify-between py-2 px-2 rounded-lg transition-all",
                                        expandedQualityCategory === 'blunder'
                                            ? "bg-red-500/10 border border-red-500/30"
                                            : "hover:bg-zinc-800/50 border border-transparent"
                                    )}
                                >
                                    <span className="flex items-center gap-2 text-xs">
                                        <XCircle className="h-3.5 w-3.5 text-red-400" />
                                        <span className="text-red-400">Blunders</span>
                                        <ChevronDown className={cn(
                                            "h-3 w-3 text-red-400/50 transition-transform",
                                            expandedQualityCategory === 'blunder' && "rotate-180"
                                        )} />
                                    </span>
                                    <div className="flex items-center gap-3 text-xs font-mono">
                                        <span className="text-zinc-300">{analysis.whiteMetrics.blunders}</span>
                                        <span className="text-zinc-600">|</span>
                                        <span className="text-zinc-300">{analysis.blackMetrics.blunders}</span>
                                    </div>
                                </button>
                                {expandedQualityCategory === 'blunder' && (
                                    <div className="mt-1 ml-6 space-y-0.5 max-h-32 overflow-y-auto custom-scrollbar">
                                        {getMovesByClassification('blunder').map(({ move, index, isWhite }) => (
                                            <button
                                                key={index}
                                                onClick={() => goToMoveWithReset(index)}
                                                className={cn(
                                                    "w-full flex items-center gap-2 px-2 py-1 rounded text-xs transition-all",
                                                    currentMoveIndex === index
                                                        ? "bg-red-500/20 text-red-300"
                                                        : "hover:bg-zinc-800/50 text-zinc-400"
                                                )}
                                            >
                                                <span className={cn("w-2 h-2 rounded", isWhite ? "bg-zinc-200" : "bg-zinc-600")} />
                                                <span className="text-zinc-500">{Math.ceil(index / 2)}{isWhite ? '.' : '...'}</span>
                                                <span className="font-mono">{move.playedMove}</span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Legend */}
                        <div className="flex items-center justify-end gap-4 mt-3 pt-3 border-t border-zinc-700/30 text-[10px] text-zinc-500">
                            <span className="flex items-center gap-1">
                                <span className="w-2 h-2 rounded bg-zinc-200"></span>
                                White
                            </span>
                            <span className="flex items-center gap-1">
                                <span className="w-2 h-2 rounded bg-zinc-600"></span>
                                Black
                            </span>
                        </div>
                    </div>

                    {/* Game Rating - "You played like a XXXX" */}
                    {(() => {
                        // Computed by the API ("You played like a XXXX")
                        const whiteGameRating = analysis.insights?.gameRating.white ?? analysis.whiteMetrics.performanceRating ?? 0;
                        const blackGameRating = analysis.insights?.gameRating.black ?? analysis.blackMetrics.performanceRating ?? 0;
                        
                        return (
                            <div className="bg-gradient-to-br from-indigo-900/30 to-purple-900/20 rounded-xl p-4 border border-indigo-500/30 backdrop-blur-sm">
                                <div className="flex items-center gap-2 mb-3">
                                    <TrendingUp className="h-4 w-4 text-indigo-400" />
                                    <h3 className="text-xs font-semibold text-indigo-300">Game Rating</h3>
                                </div>
                                
                                <div className="flex gap-3">
                                    {/* White Game Rating */}
                                    <div className="flex-1 bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30 text-center">
                                        <div className="flex items-center justify-center gap-1.5 mb-1">
                                            <span className="w-2.5 h-2.5 rounded bg-zinc-100 shadow-sm"></span>
                                            <span className="text-[10px] text-zinc-400 truncate max-w-[60px]">{analysis.game.whitePlayer.split(' ')[0]}</span>
                                        </div>
                                        <span className={cn(
                                            "text-2xl font-bold bg-gradient-to-r bg-clip-text text-transparent block",
                                            getRatingColorClass(whiteGameRating)
                                        )}>
                                            {whiteGameRating}
                                        </span>
                                        <span className="text-[9px] text-zinc-500">{analysis.insights?.ratingDescription.white ?? ''}</span>
                                    </div>
                                    
                                    {/* Black Game Rating */}
                                    <div className="flex-1 bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30 text-center">
                                        <div className="flex items-center justify-center gap-1.5 mb-1">
                                            <span className="w-2.5 h-2.5 rounded bg-zinc-600 border border-zinc-500 shadow-sm"></span>
                                            <span className="text-[10px] text-zinc-400 truncate max-w-[60px]">{analysis.game.blackPlayer.split(' ')[0]}</span>
                                        </div>
                                        <span className={cn(
                                            "text-2xl font-bold bg-gradient-to-r bg-clip-text text-transparent block",
                                            getRatingColorClass(blackGameRating)
                                        )}>
                                            {blackGameRating}
                                        </span>
                                        <span className="text-[9px] text-zinc-500">{analysis.insights?.ratingDescription.black ?? ''}</span>
                                    </div>
                                </div>
                                
                                <p className="text-[9px] text-indigo-400/50 text-center mt-2">
                                    Based on accuracy &amp; move quality
                                </p>
                            </div>
                        );
                    })()}

                    {/* ACPL */}
                    <div className="bg-gradient-to-br from-zinc-900/80 to-zinc-800/50 rounded-xl p-4 border border-zinc-700/50 backdrop-blur-sm">
                        <h3 className="text-xs font-semibold text-zinc-400 mb-3">Average Centipawn Loss</h3>
                        <div className="flex items-center justify-between">
                            <div className="text-center">
                                <span className="text-2xl font-bold text-zinc-200">{analysis.whiteMetrics.acpl.toFixed(0)}</span>
                                <span className="text-xs text-zinc-500 block">White</span>
                            </div>
                            <div className="h-8 w-px bg-zinc-700"></div>
                            <div className="text-center">
                                <span className="text-2xl font-bold text-zinc-200">{analysis.blackMetrics.acpl.toFixed(0)}</span>
                                <span className="text-xs text-zinc-500 block">Black</span>
                            </div>
                        </div>
                    </div>

                    {/* Time Analysis */}
                    {timeAnalysis && timeAnalysis.hasData ? (
                        <div className="bg-gradient-to-br from-blue-900/20 to-cyan-900/10 rounded-xl p-4 border border-blue-500/30 backdrop-blur-sm">
                            <div className="flex items-center gap-2 mb-3">
                                <Clock className="h-4 w-4 text-blue-400" />
                                <h3 className="text-xs font-semibold text-blue-300">Time Analysis</h3>
                            </div>
                            
                            <div className="space-y-3">
                                {/* White Time Stats */}
                                <div className="bg-zinc-800/50 rounded-lg p-2.5 border border-zinc-700/30">
                                    <div className="flex items-center justify-between mb-1.5">
                                        <span className="text-[10px] text-zinc-400 flex items-center gap-1">
                                            <span className="w-2 h-2 rounded bg-zinc-200"></span>
                                            {analysis.game.whitePlayer.split(' ')[0]}
                                        </span>
                                        <span className="text-xs font-mono text-blue-300">
                                            Total: {formatTime(timeAnalysis.white.total)}
                                        </span>
                                    </div>
                                    <div className="flex items-center justify-between text-[10px]">
                                        <span className="text-zinc-500">
                                            Avg: <span className="text-zinc-300 font-mono">{formatTime(timeAnalysis.white.avg)}</span>
                                        </span>
                                        <span className="text-zinc-500">
                                            Max: <span className="text-orange-400 font-mono">{formatTime(timeAnalysis.white.max)}</span>
                                        </span>
                                    </div>
                                </div>

                                {/* Black Time Stats */}
                                <div className="bg-zinc-800/50 rounded-lg p-2.5 border border-zinc-700/30">
                                    <div className="flex items-center justify-between mb-1.5">
                                        <span className="text-[10px] text-zinc-400 flex items-center gap-1">
                                            <span className="w-2 h-2 rounded bg-zinc-600"></span>
                                            {analysis.game.blackPlayer.split(' ')[0]}
                                        </span>
                                        <span className="text-xs font-mono text-blue-300">
                                            Total: {formatTime(timeAnalysis.black.total)}
                                        </span>
                                    </div>
                                    <div className="flex items-center justify-between text-[10px]">
                                        <span className="text-zinc-500">
                                            Avg: <span className="text-zinc-300 font-mono">{formatTime(timeAnalysis.black.avg)}</span>
                                        </span>
                                        <span className="text-zinc-500">
                                            Max: <span className="text-orange-400 font-mono">{formatTime(timeAnalysis.black.max)}</span>
                                        </span>
                                    </div>
                                </div>

                                {/* Current Move Time */}
                                {currentMoveIndex > 0 && analysis.moves[currentMoveIndex - 1]?.timeSpent && (
                                    <div className="pt-2 border-t border-blue-500/20">
                                        <div className="flex items-center justify-between">
                                            <span className="text-[10px] text-zinc-500">Move {currentMoveIndex} time:</span>
                                            <span className="text-sm font-mono font-bold text-blue-300">
                                                {formatTime(analysis.moves[currentMoveIndex - 1].timeSpent!)}
                                            </span>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    ) : (
                        <div className="bg-gradient-to-br from-zinc-900/50 to-zinc-800/30 rounded-xl p-4 border border-zinc-700/30 backdrop-blur-sm">
                            <div className="flex items-center gap-2 mb-2">
                                <Clock className="h-4 w-4 text-zinc-500" />
                                <h3 className="text-xs font-semibold text-zinc-500">Time Analysis</h3>
                            </div>
                            <p className="text-[10px] text-zinc-600 text-center py-2">
                                Time data not available for this game
                            </p>
                        </div>
                    )}

                    {/* Suggested Focus Areas */}
                    {suggestedFocusAreas.length > 0 && (
                        <div className="bg-gradient-to-br from-amber-900/20 to-orange-900/10 rounded-xl p-4 border border-amber-500/30 backdrop-blur-sm">
                            <div className="flex items-center gap-2 mb-3">
                                <Lightbulb className="h-4 w-4 text-amber-400" />
                                <h3 className="text-xs font-semibold text-amber-300">Suggested Focus Areas</h3>
                            </div>
                            
                            <div className="space-y-2">
                                {suggestedFocusAreas.map((suggestion, idx) => (
                                    <div 
                                        key={idx}
                                        className={cn(
                                            "rounded-lg p-2.5 border",
                                            suggestion.priority === 'high' 
                                                ? "bg-red-500/10 border-red-500/30" 
                                                : suggestion.priority === 'medium'
                                                ? "bg-amber-500/10 border-amber-500/30"
                                                : "bg-zinc-800/50 border-zinc-700/30"
                                        )}
                                    >
                                        <div className="flex items-center justify-between mb-1">
                                            <span className={cn(
                                                "text-xs font-medium",
                                                suggestion.priority === 'high' ? "text-red-400" :
                                                suggestion.priority === 'medium' ? "text-amber-400" :
                                                "text-zinc-300"
                                            )}>
                                                {suggestion.area}
                                            </span>
                                            <span className={cn(
                                                "text-[9px] px-1.5 py-0.5 rounded",
                                                suggestion.priority === 'high' 
                                                    ? "bg-red-500/20 text-red-400" 
                                                    : suggestion.priority === 'medium'
                                                    ? "bg-amber-500/20 text-amber-400"
                                                    : "bg-zinc-700/50 text-zinc-500"
                                            )}>
                                                {suggestion.priority}
                                            </span>
                                        </div>
                                        <p className="text-[10px] text-zinc-500">{suggestion.reason}</p>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                </div>
            </div>

            {/* Keyboard Shortcuts Modal */}
            {showShortcuts && <KeyboardShortcutsModal onClose={() => setShowShortcuts(false)} />}
        </div>
    );
};

export default AnalysisViewer;
