import { mapTone, type MapHub, type MapLine, type MapStation } from '../../charts/TransitMap';
import {
  worstStatus,
  type StationStatusKind,
  type TransitLineModel,
  type TransitModel,
  type TransitStationModel
} from './transitModel';

/*
 * From the model to what TransitMap draws, for the two pages that show the network: the overview
 * and the map. The words come from the page, in its own language.
 */
export interface DrawingWords {
  /** "12 devices" */
  count: (devices: number) => string;
  status: (status: StationStatusKind) => string;
  describe: (station: Pick<TransitStationModel, 'id' | 'name' | 'role' | 'status'>) => string;
}

export interface DrawingOptions {
  /** Draw each line as one stop with its count. */
  collapsed?: boolean;
  /** Keep the lines with no device: the editor offers them as places. */
  keepEmpty?: boolean;
}

export function drawTransit(
  model: Pick<TransitModel, 'lines' | 'hubs'>,
  words: DrawingWords,
  { collapsed = false, keepEmpty = false }: DrawingOptions = {}
): { lines: MapLine[]; hubs: MapHub[] } {
  const hubs: MapHub[] = model.hubs.map((hub) => ({
    id: hub.id,
    label: hub.name,
    symbol: hub.symbol,
    tone: mapTone(hub.symbol),
    description: words.describe(hub),
    kind: hub.kind,
    lineKeys: hub.lineKeys
  }));
  const inHub = new Set(hubs.flatMap((hub) => hub.lineKeys));
  const lines = model.lines.flatMap((line: TransitLineModel): MapLine[] => {
    const count = words.count(line.stations.length);
    if (collapsed) {
      if (line.stations.length === 0 && !keepEmpty) return [];
      const status = worstStatus(line.tally);
      const station: MapStation = {
        id: `line:${line.key}`,
        label: count,
        symbol: status,
        tone: mapTone(status),
        description: `${line.label}, ${count}, ${words.status(status)}`
      };
      return [{ key: line.key, heading: line.label, colour: line.colour, stations: [station] }];
    }
    // A gateway that serves this line alone comes first, an exit that ends it last; shared ones are drawn apart.
    const rank = (role: TransitStationModel['role']) => (role === 'gateway' ? 0 : role === 'exit' ? 2 : 1);
    const ordered = line.stations.filter((station) => !station.shared).map((station, index) => ({ station, index }));
    ordered.sort((a, b) => rank(a.station.role) - rank(b.station.role) || a.index - b.index);
    if (ordered.length === 0 && !inHub.has(line.key) && !keepEmpty) return [];
    const last = ordered.at(-1)?.station;
    return [
      {
        key: line.key,
        heading: line.label,
        detail: count,
        colour: line.colour,
        stations: ordered.map(
          ({ station }): MapStation => ({
            id: station.id,
            label: station.name,
            symbol: station.symbol,
            tone: mapTone(station.symbol),
            description: words.describe(station)
          })
        ),
        endId: last?.role === 'exit' ? last.id : undefined
      }
    ];
  });
  return { lines, hubs };
}
