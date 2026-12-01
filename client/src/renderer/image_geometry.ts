import type { Matrix2d, Rect } from "../bvs/types";

export type ImageDimensions = [width: number, height: number];

export function imageSourceRect(
  src: Rect,
  declared: ImageDimensions | undefined,
  width: number,
  height: number,
): Rect {
  if (!declared || (width === declared[0] && height === declared[1])) return src;
  const sx = width / declared[0];
  const sy = height / declared[1];
  return [src[0] * sx, src[1] * sy, src[2] * sx, src[3] * sy];
}

export function imageShaderMatrix(
  matrix: Matrix2d,
  declared: ImageDimensions | undefined,
  width: number,
  height: number,
): Matrix2d {
  if (!declared || (width === declared[0] && height === declared[1])) return matrix;
  const sx = declared[0] / width;
  const sy = declared[1] / height;
  const [a, b, tx, c, d, ty] = matrix;
  // Convert decoded pixels to logical pixels before applying the shader transform.
  return [a * sx, b * sy, tx, c * sx, d * sy, ty];
}
