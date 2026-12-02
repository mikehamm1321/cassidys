import { useMemo, useState } from 'react';
import type { MapConfigResponse } from '@cassidys/contracts';
import { circlePolygon } from '@cassidys/domain';
import { useMapConfig } from '../../api/map-config';
import { AreaMap } from '../../maps/AreaMap';
import type { AreaMapLoader, DrawnShape, LngLat } from '../../maps/types';
import {
  activeCircle,
  convertCircle,
  cornersProblem,
  drawnShapes,
  MAX_CORNERS,
  MAX_NO_DELIVERY_SHAPES,
  mixedWith,
  moveShape,
  newShape,
  parseDegrees,
  putShape,
  removeShape,
  roundCorner,
  withKind,
  type AreaShape,
  type Corner,
} from '../../model/deliveryArea';
import { dollars } from '../../model/money';
import { MoneyField, TextField, Toggle } from '../fields';
import type { SectionProps } from './types';

export interface DeliveryShapesEditorProps extends Pick<SectionProps, 'doc' | 'onChange'> {
  /** Tests hand the map settings and a fake map in; the back office asks the hub. */
  mapConfig?: MapConfigResponse | undefined;
  mapLoader?: AreaMapLoader | undefined;
}

interface Message {
  tone: 'ok' | 'error';
  text: string;
}

const SAVED = 'added to this draft. Press Save draft, then publish the menu to start using it.';
const closed = (points: readonly Corner[]): LngLat[] => {
  const line: LngLat[] = points.map(([lon, lat]) => [lon, lat]);
  const first = line[0];
  if (line.length >= 3 && first) line.push([first[0], first[1]]);
  return line;
};

/**
 * Q-69, ADR-0017: the shop's real delivery area, drawn. Delivery shapes carry a fee and a
 * minimum; "we do not deliver here" shapes are cut out of all of them. Every shape is also
 * a list of corners, so the section works with no map at all. A shape enters the menu draft
 * with its third corner and every later change goes straight into the draft, but only if
 * the result is a shape the hub can check (no crossing lines); it goes live when the menu
 * is published.
 */
export function DeliveryShapesEditor({
  doc,
  onChange,
  mapConfig,
  mapLoader,
}: DeliveryShapesEditorProps) {
  const delivery = doc.delivery;
  const config = useMapConfig(mapConfig);
  const [pending, setPending] = useState<AreaShape[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [selectedCorner, setSelectedCorner] = useState<number | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [message, setMessage] = useState<Message | undefined>(undefined);
  const [redraw, setRedraw] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newLatitude, setNewLatitude] = useState('');
  const [newLongitude, setNewLongitude] = useState('');

  const saved = drawnShapes(delivery);
  const shapes = [...saved, ...pending.filter((p) => !saved.some((s) => s.key === p.key))];
  const selected = shapes.find((shape) => shape.key === selectedKey);
  const circle = activeCircle(delivery);
  const other = mixedWith(delivery);
  const deliveryShapes = saved.filter((shape) => shape.kind === 'DELIVERY');

  const refuse = (text: string) => {
    setMessage({ tone: 'error', text });
    // Puts a dragged handle back where the draft says it is.
    setRedraw((n) => n + 1);
  };
  const select = (key: string | undefined, add = false) => {
    setSelectedKey(key);
    setSelectedCorner(undefined);
    setAdding(add);
    setConfirmDelete(false);
    setNewLatitude('');
    setNewLongitude('');
  };

  /** Keep a change: in the draft once the shape has 3 corners, beside it until then. */
  const keep = (shape: AreaShape, previousKey = shape.key): boolean => {
    const others = pending.filter((p) => p.key !== previousKey && p.key !== shape.key);
    if (shape.points.length < 3) {
      if (saved.some((s) => s.key === previousKey)) {
        refuse('A shape needs at least 3 corners. Delete the whole shape instead.');
        return false;
      }
      setPending([...others, shape]);
      setMessage(undefined);
      return true;
    }
    const problem = cornersProblem(shape.points);
    if (problem !== undefined) {
      refuse(problem);
      return false;
    }
    const isNew = !saved.some((s) => s.key === previousKey);
    const base = previousKey === shape.key ? delivery : removeShape(delivery, previousKey);
    onChange({ ...doc, delivery: putShape(base, shape) });
    setPending(others);
    setMessage(isNew ? { tone: 'ok', text: `${shape.name}: ${SAVED}` } : undefined);
    return true;
  };

  const add = (kind: AreaShape['kind']) => {
    if (
      kind === 'NO_DELIVERY' &&
      shapes.filter((s) => s.kind === 'NO_DELIVERY').length >= MAX_NO_DELIVERY_SHAPES
    ) {
      refuse(`There can be at most ${String(MAX_NO_DELIVERY_SHAPES)} no-delivery shapes.`);
      return;
    }
    const shape = newShape(delivery, kind, pending);
    setPending([...pending, shape]);
    select(shape.key, true);
    setMessage(undefined);
  };
  const withPoints = (shape: AreaShape, points: Corner[]) => keep({ ...shape, points });
  const addCorner = (shape: AreaShape, corner: Corner, after?: number) => {
    if (shape.points.length >= MAX_CORNERS) {
      refuse(`A shape can have at most ${String(MAX_CORNERS)} corners.`);
      return false;
    }
    const at = after === undefined ? shape.points.length : after + 1;
    const points = [...shape.points.slice(0, at), roundCorner(corner), ...shape.points.slice(at)];
    if (!withPoints(shape, points)) return false;
    setSelectedCorner(at);
    return true;
  };
  const moveCorner = (shape: AreaShape, index: number, corner: Corner) => {
    const points = shape.points.map((p, i) => (i === index ? roundCorner(corner) : p));
    if (withPoints(shape, points)) setSelectedCorner(index);
  };
  const deleteCorner = (shape: AreaShape, index: number) => {
    if (
      withPoints(
        shape,
        shape.points.filter((_, i) => i !== index),
      )
    )
      setSelectedCorner(undefined);
  };
  const deleteShape = (shape: AreaShape) => {
    setPending(pending.filter((p) => p.key !== shape.key));
    if (saved.some((s) => s.key === shape.key))
      onChange({ ...doc, delivery: removeShape(delivery, shape.key) });
    select(undefined);
    setMessage({
      tone: 'ok',
      text: `${shape.name} is deleted in this draft. Press Save draft, then publish the menu to apply.`,
    });
  };
  const convert = () => {
    const result = convertCircle(delivery);
    if (!result) return;
    onChange({ ...doc, delivery: result.delivery });
    select(result.key);
    setMessage({
      tone: 'ok',
      text: 'The circle is now a shape with the same fee and minimum, and the circle is switched off in the draft. Move its corners to match where the shop really goes, press Save draft, then publish the menu.',
    });
  };

  const drawn = useMemo<DrawnShape[]>(() => {
    const list: DrawnShape[] = shapes.map((shape) => ({
      key: shape.key,
      kind: shape.kind,
      selected: shape.key === selectedKey,
      active: shape.active,
      line: closed(shape.points),
    }));
    if (circle)
      list.push({
        key: 'circle',
        kind: 'OUTLINE',
        selected: false,
        active: true,
        line: closed(circlePolygon(circle.center, circle.miles, 64)),
      });
    return list;
    // The draft and the unsaved shapes decide what is drawn.
  }, [JSON.stringify(shapes), selectedKey, JSON.stringify(circle)]);

  const subtitle = (shape: AreaShape) => {
    const count = shape.points.length;
    const parts = [
      shape.kind === 'DELIVERY' ? 'We deliver here' : 'We do not deliver here',
      count < 3
        ? `Not saved yet: ${String(count)} of at least 3 corners`
        : `${String(count)} corners`,
    ];
    if (shape.kind === 'DELIVERY')
      parts.push(
        `fee ${dollars(shape.feeCents)}`,
        `minimum ${dollars(shape.minimumSubtotalCents)}`,
      );
    if (!shape.active) parts.push('switched off');
    return parts.join(' · ');
  };

  return (
    <>
      <h3>Draw the delivery area</h3>
      <p className="help">
        Draw one or more shapes where the shop delivers, each with its own fee and order minimum.
        Draw a “we do not deliver here” shape over any pocket the shop skips: it is cut out of every
        delivery shape, and an address on its edge is not delivered to. Where two delivery shapes
        overlap, the one higher in the list is used.
      </p>
      {circle && (
        <div className="banner banner-info">
          <p>
            The circle of {String(circle.miles)} miles is in use
            {mapReady ? ' (the dashed line on the map)' : ''}.{' '}
            {deliveryShapes.some((s) => s.active)
              ? 'It is still on. An address that is inside both the circle and a delivery shape is refused, because the hub cannot tell which fee applies. Turn the radius off below to use only the shapes.'
              : 'Turn it into a shape to start from it, then move the corners.'}
          </p>
          {!deliveryShapes.some((s) => s.active) && (
            <button type="button" className="btn" onClick={convert}>
              Turn the circle into a shape
            </button>
          )}
        </div>
      )}
      {!circle && other && (
        <p className="banner banner-info">
          Another delivery zone is also in use ({other.name}, under “Other delivery zones” below).
          An address that is inside both it and a delivery shape is refused, because the hub cannot
          tell which fee applies.
        </p>
      )}
      {message &&
        (message.tone === 'error' ? (
          <p className="banner banner-error" role="alert">
            {message.text}
          </p>
        ) : (
          <p className="banner banner-ok" data-testid="area-message">
            {message.text}
          </p>
        ))}
      <AreaMap
        token={config === undefined ? undefined : (config.map?.publicToken ?? null)}
        shop={config?.shop ?? circle?.center ?? null}
        shapes={drawn}
        editing={
          selected
            ? {
                name: selected.name,
                points: selected.points.map(([lon, lat]) => [lon, lat] as LngLat),
                adding,
              }
            : undefined
        }
        selectedCorner={selectedCorner}
        redraw={redraw}
        onTap={(at) => {
          if (selected) addCorner(selected, at);
        }}
        onMoveCorner={(index, to) => {
          if (selected) moveCorner(selected, index, to);
        }}
        onSelectCorner={setSelectedCorner}
        onInsertCorner={(index, at) => {
          if (selected) addCorner(selected, at, index);
        }}
        onReady={setMapReady}
        loader={mapLoader}
      />
      <div className="area-tools">
        <button
          type="button"
          className="btn btn-add"
          onClick={() => {
            add('DELIVERY');
          }}
        >
          + Add a delivery shape
        </button>
        <button
          type="button"
          className="btn btn-add"
          onClick={() => {
            add('NO_DELIVERY');
          }}
        >
          + Add a “we do not deliver here” shape
        </button>
      </div>
      {shapes.length === 0 && <p className="help">No shapes are drawn in this draft.</p>}
      {shapes.map((shape) => {
        const open = shape.key === selectedKey;
        const position = deliveryShapes.findIndex((s) => s.key === shape.key);
        return (
          <section
            key={shape.key}
            className={`area-shape${shape.kind === 'NO_DELIVERY' ? ' is-cut' : ''}${shape.active ? '' : ' is-off'}${open ? ' is-selected' : ''}`}
            aria-label={shape.name === '' ? '(no name)' : shape.name}
          >
            <div className="area-shape-head">
              <h4>{shape.name === '' ? '(no name)' : shape.name}</h4>
              <span className="area-shape-sub">{subtitle(shape)}</span>
              <button
                type="button"
                className="btn"
                aria-expanded={open}
                onClick={() => {
                  select(open ? undefined : shape.key, shape.points.length < 3);
                }}
              >
                {open ? 'Done' : 'Change'}
              </button>
            </div>
            {open && (
              <div className="area-shape-body">
                <div className="grid-3">
                  <TextField
                    label="Name"
                    value={shape.name}
                    onChange={(name) => {
                      keep({ ...shape, name });
                    }}
                  />
                  {shape.kind === 'DELIVERY' && (
                    <>
                      <MoneyField
                        label="Delivery fee"
                        cents={shape.feeCents}
                        onChange={(feeCents) => {
                          if (feeCents !== undefined) keep({ ...shape, feeCents });
                        }}
                      />
                      <MoneyField
                        label="Order minimum for delivery"
                        cents={shape.minimumSubtotalCents}
                        onChange={(minimumSubtotalCents) => {
                          if (minimumSubtotalCents !== undefined)
                            keep({ ...shape, minimumSubtotalCents });
                        }}
                      />
                    </>
                  )}
                </div>
                <div className="toggles">
                  <Toggle
                    label="We do not deliver here"
                    offLabel="We deliver here"
                    checked={shape.kind === 'NO_DELIVERY'}
                    onChange={(cut) => {
                      const next = withKind(shape, cut ? 'NO_DELIVERY' : 'DELIVERY', delivery);
                      if (keep(next, shape.key)) setSelectedKey(next.key);
                    }}
                  />
                  <Toggle
                    label="In use"
                    offLabel="Switched off"
                    checked={shape.active}
                    onChange={(active) => {
                      keep({ ...shape, active });
                    }}
                  />
                </div>
                <div className="area-tools">
                  {mapReady && (
                    <button
                      type="button"
                      className={`btn${adding ? ' btn-selected' : ''}`}
                      aria-pressed={adding}
                      onClick={() => {
                        setAdding(!adding);
                      }}
                    >
                      Add corners by tapping the map
                    </button>
                  )}
                  {shape.kind === 'DELIVERY' && deliveryShapes.length > 1 && position >= 0 && (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={position === 0}
                        onClick={() => {
                          onChange({ ...doc, delivery: moveShape(delivery, shape.key, -1) });
                        }}
                      >
                        Move up
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={position === deliveryShapes.length - 1}
                        onClick={() => {
                          onChange({ ...doc, delivery: moveShape(delivery, shape.key, 1) });
                        }}
                      >
                        Move down
                      </button>
                    </>
                  )}
                  {confirmDelete ? (
                    <>
                      <span>Delete this shape and all its corners?</span>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => {
                          deleteShape(shape);
                        }}
                      >
                        Yes, delete the shape
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setConfirmDelete(false);
                        }}
                      >
                        Keep it
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        setConfirmDelete(true);
                      }}
                    >
                      Delete shape
                    </button>
                  )}
                </div>
                <p className="help">
                  {mapReady
                    ? adding
                      ? 'Tap the map to place the corners in order around the area. Drag a corner to move it.'
                      : 'Drag a corner to move it. Tap a “+” on a side to add a corner there. Or type the numbers below.'
                    : 'Each corner is a latitude and a longitude. In Google Maps, right-click a spot and click the numbers shown at the top to copy them.'}
                </p>
                {shape.points.length > 0 && (
                  <table className="area-corners">
                    <thead>
                      <tr>
                        <th scope="col">Corner</th>
                        <th scope="col">Latitude</th>
                        <th scope="col">Longitude</th>
                        <th scope="col">
                          <span className="visually-hidden">Delete</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {shape.points.map((point, index) => (
                        <CornerRow
                          key={`${String(index)}:${String(point[0])}:${String(point[1])}:${String(redraw)}`}
                          index={index}
                          point={point}
                          selected={index === selectedCorner}
                          onSelect={() => {
                            setSelectedCorner(index);
                          }}
                          onMove={(corner) => {
                            moveCorner(shape, index, corner);
                          }}
                          onDelete={() => {
                            deleteCorner(shape, index);
                          }}
                        />
                      ))}
                    </tbody>
                  </table>
                )}
                <div className="grid-3">
                  <TextField
                    label="New corner latitude"
                    value={newLatitude}
                    placeholder="36.925226"
                    onChange={setNewLatitude}
                  />
                  <TextField
                    label="New corner longitude"
                    value={newLongitude}
                    placeholder="-121.763197"
                    onChange={setNewLongitude}
                  />
                  <button
                    type="button"
                    className="btn"
                    style={{ alignSelf: 'end' }}
                    onClick={() => {
                      const lat = parseDegrees(newLatitude);
                      const lon = parseDegrees(newLongitude);
                      if (
                        lat === undefined ||
                        lon === undefined ||
                        lat < -90 ||
                        lat > 90 ||
                        lon < -180 ||
                        lon > 180
                      ) {
                        refuse(
                          'Enter the new corner as two numbers: a latitude between -90 and 90 (like 36.925226) and a longitude between -180 and 180 (like -121.763197).',
                        );
                        return;
                      }
                      if (addCorner(shape, [lon, lat], selectedCorner)) {
                        setNewLatitude('');
                        setNewLongitude('');
                      }
                    }}
                  >
                    {selectedCorner === undefined
                      ? 'Add corner'
                      : `Add corner after corner ${String(selectedCorner + 1)}`}
                  </button>
                </div>
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}

interface CornerRowProps {
  index: number;
  point: Corner;
  selected: boolean;
  onSelect: () => void;
  onMove: (corner: Corner) => void;
  onDelete: () => void;
}

/** One corner as two numbers. A change is kept when the field is left or Enter is pressed. */
function CornerRow({ index, point, selected, onSelect, onMove, onDelete }: CornerRowProps) {
  const [latitude, setLatitude] = useState(String(point[1]));
  const [longitude, setLongitude] = useState(String(point[0]));
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const n = String(index + 1);
  const commit = () => {
    const lat = parseDegrees(latitude);
    const lon = parseDegrees(longitude);
    if (lat === undefined || lat < -90 || lat > 90) {
      setProblem('Latitude: a number between -90 and 90');
      return;
    }
    if (lon === undefined || lon < -180 || lon > 180) {
      setProblem('Longitude: a number between -180 and 180');
      return;
    }
    setProblem(undefined);
    if (lat !== point[1] || lon !== point[0]) onMove([lon, lat]);
  };
  const input = (label: string, value: string, set: (text: string) => void) => (
    <input
      className="input mono"
      type="text"
      inputMode="decimal"
      aria-label={label}
      value={value}
      onFocus={onSelect}
      onChange={(event) => {
        set(event.target.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit();
      }}
    />
  );
  return (
    <tr className={selected ? 'is-selected' : undefined}>
      <th scope="row">{n}</th>
      <td>
        {input(`Corner ${n} latitude`, latitude, setLatitude)}
        {problem !== undefined && (
          <span className="area-corner-problem" role="alert">
            {problem}
          </span>
        )}
      </td>
      <td>{input(`Corner ${n} longitude`, longitude, setLongitude)}</td>
      <td>
        <button
          type="button"
          className="btn btn-danger btn-small"
          aria-label={`Delete corner ${n}`}
          onClick={onDelete}
        >
          Delete
        </button>
      </td>
    </tr>
  );
}
