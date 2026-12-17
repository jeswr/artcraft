import { memo, useLayoutEffect, useRef, useState } from "react";
import Konva from "konva";
import { Text as KonvaText } from "react-konva";
import {
  layoutHidText,
  overBudgetTextIds,
  textLayout,
  TEXT_NODE_PADDING,
  visibleChars,
} from "./textLayout";
import { TextNode as TextNodeData } from "../types";
import { useMoodboardStore } from "../MoodboardStore";
import { useNodeDrag } from "../interactions/useNodeDrag";

interface Props {
  node: TextNodeData;
  draggable: boolean;
  selected: boolean;
  onSelect: (
    id: string,
    e: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) => void;
}

const TextNodeInner = ({ node, draggable, selected, onSelect }: Props) => {
  const drag = useNodeDrag(node.id);
  const setEditingText = useMoodboardStore((s) => s.setEditingText);
  // Selector compares a single id — only the TextNode whose isEditing
  // actually flips will re-render when someone enters/exits text edit.
  const isEditing = useMoodboardStore(
    (s) => s.transient.editingTextId === node.id,
  );

  // Past the board's layout budget the note is drawn from its first
  // characters only; decided once per node set, the same on every render.
  const overBudget = useMoodboardStore((s) =>
    overBudgetTextIds(s.nodes).has(node.id),
  );

  // Konva lays out a bounded part of the note (textLayout.ts); the stored
  // text is unchanged and the edit overlay shows all of it.
  const shownText = isEditing ? "" : node.text || "Note";
  const layout = textLayout(shownText, node.height, node.fontSize, overBudget);
  const textRef = useRef<Konva.Text | null>(null);
  const [hidden, setHidden] = useState(false);
  // A resize sets Konva's own height to the drawn height scaled; when the
  // bounded height is unchanged react-konva does not set it again, so do it
  // here on every render (closing review at 7b9389a, finding 2).
  useLayoutEffect(() => {
    const shape = textRef.current;
    if (shape && shape.height() !== layout.height) shape.height(layout.height);
  });
  useLayoutEffect(() => {
    const lines = textRef.current?.textArr ?? [];
    let laidOutChars = 0;
    for (const line of lines) laidOutChars += visibleChars(line.text);
    setHidden(layoutHidText(layout, lines.length, node.fontSize, laidOutChars));
  }, [layout.text, layout.height, node.width, node.fontSize]);

  const handleSelect = (
    e: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) => onSelect(node.id, e);

  return (
    <>
      <KonvaText
        ref={textRef}
        id={node.id}
        x={node.x}
        y={node.y}
        width={node.width}
        height={layout.height}
        rotation={node.rotation}
        text={layout.text}
        fontSize={node.fontSize}
        fill={node.color}
        padding={TEXT_NODE_PADDING}
        // A clamped layout keeps the node's own hit area.
        hitFunc={
          layout.heightClamped
            ? (context, shape) => {
                context.beginPath();
                context.rect(0, 0, node.width, node.height);
                context.closePath();
                context.fillStrokeShape(shape);
              }
            : undefined
        }
        draggable={draggable}
        onMouseDown={handleSelect}
        onTouchStart={handleSelect}
        onDblClick={() => setEditingText(node.id)}
        onDblTap={() => setEditingText(node.id)}
        onDragStart={drag.onDragStart}
        onDragMove={drag.onDragMove}
        onDragEnd={drag.onDragEnd}
        stroke={selected ? "#3b82f6" : undefined}
        strokeWidth={selected ? 0.5 : 0}
      />
      {hidden && (
        <KonvaText
          x={node.x}
          y={node.y}
          rotation={node.rotation}
          offsetY={-layout.height}
          text="Only part of this note is drawn here. Its full text is kept; double-click to read it."
          fontSize={12}
          fill={node.color}
          listening={false}
        />
      )}
    </>
  );
};

export const TextNode = memo(TextNodeInner);
