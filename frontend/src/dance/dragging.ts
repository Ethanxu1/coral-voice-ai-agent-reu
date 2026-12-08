// How blocks in the dance program drag: a plain drag lifts just that block and
// the blocks below close the gap; Shift+drag takes the block and everything
// below it (Blockly's own default is the other way round, with Ctrl).
import * as Blockly from 'blockly/core'

class StepDragStrategy extends Blockly.dragging.BlockDragStrategy {
  protected override shouldHealStack(e: PointerEvent | KeyboardEvent | undefined): boolean {
    if (!(e instanceof PointerEvent)) return super.shouldHealStack(e)
    // A block with nothing above it to reconnect to (the start block) always takes its program.
    return !e.shiftKey && !!this.block.previousConnection
  }
}

/** Give every block in `workspace` the dance program's drag behavior. */
export function applyStepDragging(workspace: Blockly.WorkspaceSvg): void {
  const done = new WeakSet<Blockly.BlockSvg>()
  workspace.addChangeListener(() => {
    // Not mid-drag: a block pulled off the shelf is created while it's being dragged,
    // and swapping its strategy then breaks that drag. It's picked up once the drag ends.
    if (workspace.isDragging()) return
    for (const block of workspace.getAllBlocks(false)) {
      if (done.has(block)) continue
      block.setDragStrategy(new StepDragStrategy(block))
      done.add(block)
    }
  })
}
