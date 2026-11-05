// PERF-TODO: tile-native pixel algorithms; this tool uses the materialize/commit compatibility bridge.
import { RetouchTool } from './retouch';
export const historyBrushTool = new RetouchTool('history-brush', 'History Brush', 'history', 'history', 'y');
