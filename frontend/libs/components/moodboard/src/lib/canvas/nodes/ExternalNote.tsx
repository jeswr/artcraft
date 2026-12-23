// AUTHORED-BY Claude Opus 5.6
import { Rect, Text } from "react-konva";

interface Props {
  node: { x: number; y: number; width: number; height: number; rotation: number };
  note: string;
}

// Why a pod picture is not drawn, written over its place on the canvas. A place
// too small to read it in (or flipped) shows none.
export const ExternalNote = ({ node, note }: Props) => {
  if (node.width < 80 || node.height < 40) return null;
  const { x, y, width, height, rotation } = node;
  return (
    <>
    <Rect x={x} y={y} width={width} height={height} rotation={rotation} fill="#2b2b31" listening={false} />
    <Text
      x={x}
      y={y}
      width={width}
      height={height}
      rotation={rotation}
      text={note}
      fontSize={Math.min(16, Math.max(10, width / 16))}
      padding={8}
      align="center"
      verticalAlign="middle"
      fill="#c9c9d1"
      listening={false}
    />
    </>
  );
};
