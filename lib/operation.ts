export const idleTimeout = 15 * 60_000
export const operationTimeout = 60 * 60_000
export const commandTimeout = 120_000

export type PageInput =
  | {
      type: 'move' | 'down' | 'up'
      x: number
      y: number
      button: 'left' | 'middle' | 'right'
      clicks: number
    }
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | {
      type: 'keyDown' | 'keyUp'
      key: string
      code: string
      keyCode: number
      modifiers: number
      repeat: boolean
    }
  | { type: 'text'; text: string }
  | { type: 'blur' }

export type OperationCommand =
  | { type: 'activity' | 'reset' | 'reload' | 'home' }
  | { type: 'eval'; mode: 'repl' | 'script'; code: string; trace: boolean; id: string }

export type OperationEvent =
  | { type: 'state'; idleAt: number; deadline: number; busy: boolean; now: number }
  | { type: 'output'; level: 'INFO' | 'DEBUG' | 'WARN' | 'ERROR' | 'RESULT' | 'FETCH'; message: string }
  | { type: 'reset' }
