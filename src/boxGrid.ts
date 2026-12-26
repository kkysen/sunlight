/**
 * A grid over many small boxes, for finding those that touch a small query box.
 * A route asks for the trees near each of tens of thousands of segments, under each of its slices' suns.
 * The boxes there are alike in size, so each lies in a few cells and a query reads a few,
 * which costs less than descending an R-tree, and filling the grid costs less than sorting one.
 */

/** Cells per box, at most, so that a few boxes far apart don't make a huge grid. */
const MAX_CELLS_PER_BOX = 4;

/** A cell's size, as a multiple of the boxes' mean size. */
const CELL_BOXES = 2;

/** Most hits sorted by insertion, which takes time quadratic in their number. */
const MAX_INSERTION_SORT = 64;

export class BoxGrid {
  /** The boxes the last {@link search} found, by index, in increasing order, before the count it returned. */
  hits = new Uint32Array(64);
  private readonly minX: number;
  private readonly minY: number;
  private readonly perX: number;
  private readonly perY: number;
  private readonly columns: number;
  private readonly rows: number;
  /** Where each cell's boxes start in `items`; one more than there are cells. */
  private readonly starts: Uint32Array;
  private readonly items: Uint32Array;

  /** `boxes` holds each box's `minX, minY, maxX, maxY`, one after another, all finite. There must be at least one. */
  constructor(private readonly boxes: Float64Array) {
    const count = boxes.length / 4;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < boxes.length; i += 4) {
      const x0 = boxes[i] as number;
      const y0 = boxes[i + 1] as number;
      const x1 = boxes[i + 2] as number;
      const y1 = boxes[i + 3] as number;
      minX = Math.min(minX, x0);
      minY = Math.min(minY, y0);
      maxX = Math.max(maxX, x1);
      maxY = Math.max(maxY, y1);
      sumX += x1 - x0;
      sumY += y1 - y0;
    }
    // At least 1, which also keeps boxes of no size from making cells of none.
    let cellX = Math.max(1, (CELL_BOXES * sumX) / count);
    let cellY = Math.max(1, (CELL_BOXES * sumY) / count);
    const cells = ((maxX - minX) / cellX) * ((maxY - minY) / cellY);
    const grow = Math.sqrt(Math.max(1, cells / (MAX_CELLS_PER_BOX * count)));
    cellX *= grow;
    cellY *= grow;
    this.minX = minX;
    this.minY = minY;
    this.perX = 1 / cellX;
    this.perY = 1 / cellY;
    this.columns = Math.floor((maxX - minX) * this.perX) + 1;
    this.rows = Math.floor((maxY - minY) * this.perY) + 1;
    // A counting sort: each cell's number of boxes, then its start, moved back as its boxes are put in.
    const starts = new Uint32Array(this.columns * this.rows + 1);
    for (let i = 0; i < boxes.length; i += 4) {
      const lastColumn = this.column(boxes[i + 2] as number);
      const lastRow = this.row(boxes[i + 3] as number);
      for (let row = this.row(boxes[i + 1] as number); row <= lastRow; row++) {
        for (let column = this.column(boxes[i] as number); column <= lastColumn; column++) {
          const cell = row * this.columns + column;
          starts[cell] = (starts[cell] as number) + 1;
        }
      }
    }
    let total = 0;
    for (let cell = 0; cell < starts.length; cell++) {
      total += starts[cell] as number;
      starts[cell] = total;
    }
    const items = new Uint32Array(total);
    for (let i = boxes.length - 4; i >= 0; i -= 4) {
      const lastColumn = this.column(boxes[i + 2] as number);
      const lastRow = this.row(boxes[i + 3] as number);
      for (let row = this.row(boxes[i + 1] as number); row <= lastRow; row++) {
        for (let column = this.column(boxes[i] as number); column <= lastColumn; column++) {
          const cell = row * this.columns + column;
          const at = (starts[cell] as number) - 1;
          starts[cell] = at;
          items[at] = i / 4;
        }
      }
    }
    this.starts = starts;
    this.items = items;
  }

  /** The column holding `x`, or the nearest one. The same rounding places boxes and queries, so none that touch are missed. */
  private column(x: number): number {
    return Math.max(0, Math.min(this.columns - 1, Math.floor((x - this.minX) * this.perX)));
  }

  private row(y: number): number {
    return Math.max(0, Math.min(this.rows - 1, Math.floor((y - this.minY) * this.perY)));
  }

  /** Find the boxes that overlap or touch the given one, into {@link hits}, and return how many there are. */
  search(minX: number, minY: number, maxX: number, maxY: number): number {
    const { boxes, starts, items, columns } = this;
    const firstColumn = this.column(minX);
    const lastColumn = this.column(maxX);
    const firstRow = this.row(minY);
    const lastRow = this.row(maxY);
    let count = 0;
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        const cell = row * columns + column;
        const end = starts[cell + 1] as number;
        for (let k = starts[cell] as number; k < end; k++) {
          const item = items[k] as number;
          const i = item * 4;
          const x0 = boxes[i] as number;
          const y0 = boxes[i + 1] as number;
          if (x0 > maxX || y0 > maxY || (boxes[i + 2] as number) < minX || (boxes[i + 3] as number) < minY) {
            continue;
          }
          // Of the cells read that hold this box, count it only in the first.
          if ((column > firstColumn && this.column(x0) < column) || (row > firstRow && this.row(y0) < row)) {
            continue;
          }
          if (count === this.hits.length) {
            const grown = new Uint32Array(2 * count);
            grown.set(this.hits);
            this.hits = grown;
          }
          this.hits[count++] = item;
        }
      }
    }
    this.sort(count);
    return count;
  }

  /** Put the first `count` hits in order: by insertion for the few there usually are. */
  private sort(count: number): void {
    const { hits } = this;
    if (count > MAX_INSERTION_SORT) {
      hits.subarray(0, count).sort();
      return;
    }
    for (let i = 1; i < count; i++) {
      const hit = hits[i] as number;
      let j = i;
      while (j > 0 && (hits[j - 1] as number) > hit) {
        hits[j] = hits[j - 1] as number;
        j--;
      }
      hits[j] = hit;
    }
  }
}
