import { defineBlock } from '../../platform/index.js'
import { ContinuousBody } from './Bubbles.js'

export { setReplyModeSource } from './resolve.js'

/**
 * 连续消息积木：把助手正文切成多条气泡。
 *
 * 为什么单独一块：它只接管「正文怎么排」，不改请求（约束语由 roles 的 persona 拼进 system）、
 * 不改存储（消息仍是一条），所以一块出问题只是这条消息退回单气泡。
 */
export const continuous = defineBlock({
  id: 'continuous',
  order: 5,
  flags: { continuous: true },
  slots: {
    'message.body': [
      {
        id: 'bubbles',
        order: 0,
        // replace：接管正文渲染；关掉开关时槽位为空，上游 fallback 照常渲染
        mode: 'replace',
        render: (payload) => <ContinuousBody {...payload} />,
      },
    ],
  },
})
