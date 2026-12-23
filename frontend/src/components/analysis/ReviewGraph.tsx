import { useEffect, useMemo, useRef, useState } from 'react';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ReferenceLine, ReferenceDot } from 'recharts';
import { cn } from '../../lib/utils';
import { buildEvalGraphData } from '../../lib/analysis/evaluation';
import type { EvalGraphPoint } from '../../lib/analysis/evaluation';
import type { MoveAnalysis } from '../../types/analysis';

// Chess.com-style Review Graph using Recharts Area Chart.
// Defined at module level so it keeps its state (measured size) between
// renders of the viewer instead of remounting every time.
const getClassificationColor = (classification: string): string => {
    switch (classification) {
        case 'brilliant': return '#22d3ee';
        case 'great': return '#3b82f6';
        case 'inaccuracy': return '#facc15';
        case 'mistake': return '#f97316';
        case 'blunder': return '#ef4444';
        default: return '#a1a1aa';
    }
};

// Custom tooltip
const CustomTooltip = ({ active, payload }: { active?: boolean; payload?: Array<{ payload: EvalGraphPoint }> }) => {
    if (!active || !payload || !payload[0]) return null;

    const data = payload[0].payload;
    if (data.moveIndex === 0) return null;

    return (
        <div className="bg-zinc-800/95 border border-zinc-700 rounded-lg px-3 py-2 shadow-xl backdrop-blur-sm">
            <div className="flex items-center gap-2 mb-1">
                <span className="text-xs text-zinc-400">{data.moveNumber}</span>
                <span className="font-semibold text-white">{data.playedMove}</span>
                {data.classification && (
                    <span
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: getClassificationColor(data.classification) }}
                    />
                )}
            </div>
            <div className="flex items-center gap-1">
                <span className="text-xs text-zinc-500">Eval:</span>
                <span className={cn(
                    "font-mono text-sm font-bold",
                    data.evaluation > 0 ? "text-white" :
                        data.evaluation < 0 ? "text-zinc-400" : "text-zinc-300"
                )}>
                    {data.displayEval}
                </span>
            </div>
        </div>
    );
};

export const ReviewGraph = ({ moves, currentIndex, onMoveClick }: {
    moves: MoveAnalysis[];
    currentIndex: number;
    onMoveClick: (index: number) => void;
}) => {
    // Use ref to track container and dimensions
    const containerRef = useRef<HTMLDivElement>(null);
    const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
    
    useEffect(() => {
        const updateDimensions = () => {
            if (containerRef.current) {
                const { width, height } = containerRef.current.getBoundingClientRect();
                if (width > 0 && height > 0) {
                    setDimensions({ width, height });
                }
            }
        };
        
        // Initial measurement after a short delay
        const timer = setTimeout(updateDimensions, 50);
        
        // Also listen for resize
        window.addEventListener('resize', updateDimensions);
        
        return () => {
            clearTimeout(timer);
            window.removeEventListener('resize', updateDimensions);
        };
    }, []);
    
    // Prepare data for Recharts (white's perspective, from the API's scores)
    const chartData = useMemo(() => buildEvalGraphData(moves), [moves]);

    // Find notable moves for dots
    const notableMoves = useMemo(() => {
        return chartData.filter(d => d.isNotable);
    }, [chartData]);

    // Handle chart click - using type assertion for recharts compatibility
    const handleChartClick = (data: unknown) => {
        const chartData = data as { activePayload?: Array<{ payload: { moveIndex: number } }> } | null;
        if (chartData && chartData.activePayload && chartData.activePayload[0]) {
            const moveIndex = chartData.activePayload[0].payload.moveIndex;
            if (moveIndex > 0) {
                onMoveClick(moveIndex);
            }
        }
    };

    return (
        <div className="bg-zinc-900/95 rounded-xl border border-zinc-800/80 overflow-hidden">
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-zinc-800/60">
                <span className="text-sm font-medium text-zinc-300">Evaluation Graph</span>
                <div className="flex items-center gap-4 text-xs text-zinc-500">
                    <span className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-sm bg-white/80"></span>
                        White
                    </span>
                    <span className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-sm bg-zinc-600"></span>
                        Black
                    </span>
                </div>
            </div>

            {/* Chart */}
            <div ref={containerRef} className="h-32 w-full px-2" style={{ minWidth: 200, minHeight: 128 }}>
                {dimensions.width > 0 && dimensions.height > 0 ? (
                    <AreaChart
                        width={dimensions.width}
                        height={dimensions.height}
                        data={chartData}
                        margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                        onClick={handleChartClick}
                    >
                        <defs>
                            <linearGradient id="positiveGradient" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="#ffffff" stopOpacity={0.4} />
                                <stop offset="100%" stopColor="#ffffff" stopOpacity={0.05} />
                            </linearGradient>
                            <linearGradient id="negativeGradient" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="#27272a" stopOpacity={0.05} />
                                <stop offset="100%" stopColor="#27272a" stopOpacity={0.6} />
                            </linearGradient>
                        </defs>

                        {/* Center reference line (equal position) */}
                        <ReferenceLine y={0} stroke="rgba(113, 113, 122, 0.4)" strokeDasharray="3 3" />

                        {/* Current move indicator */}
                        {currentIndex > 0 && (
                            <ReferenceLine
                                x={currentIndex}
                                stroke="#22c55e"
                                strokeWidth={2}
                            />
                        )}

                        <XAxis
                            dataKey="moveIndex"
                            hide
                            type="number"
                            domain={[0, 'dataMax']}
                        />
                        <YAxis
                            hide
                            domain={[-10, 10]}
                            type="number"
                        />
                        <Tooltip
                            content={<CustomTooltip />}
                            cursor={{ stroke: 'rgba(255,255,255,0.2)', strokeWidth: 1 }}
                        />

                        {/* Area for positive values (white advantage) */}
                        <Area
                            type="monotone"
                            dataKey="evaluation"
                            stroke="rgba(200, 200, 210, 0.8)"
                            strokeWidth={1.5}
                            fill="url(#positiveGradient)"
                            fillOpacity={1}
                            baseValue={0}
                            isAnimationActive={false}
                        />

                        {/* Notable move markers */}
                        {notableMoves.map((move) => (
                            <ReferenceDot
                                key={move.moveIndex}
                                x={move.moveIndex}
                                y={move.evaluation}
                                r={4}
                                fill={getClassificationColor(move.classification)}
                                stroke="rgba(0,0,0,0.3)"
                                strokeWidth={1}
                            />
                        ))}
                    </AreaChart>
                ) : (
                    <div className="w-full h-full flex items-center justify-center">
                        <div className="w-6 h-6 border-2 border-zinc-600 border-t-zinc-400 rounded-full animate-spin" />
                    </div>
                )}
            </div>

            {/* Legend */}
            <div className="flex items-center justify-center gap-4 px-4 py-2 border-t border-zinc-800/60 text-[10px] text-zinc-500">
                <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-cyan-400"></span>
                    Brilliant
                </span>
                <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-blue-500"></span>
                    Great
                </span>
                <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-yellow-400"></span>
                    Inaccuracy
                </span>
                <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-orange-500"></span>
                    Mistake
                </span>
                <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-red-500"></span>
                    Blunder
                </span>
            </div>
        </div>
    );
};

export default ReviewGraph;
