import {
  IconDownloadOutline16,
  IconEditOutline16,
  IconWarningOutline16,
} from '../../../components/base/icons.js'
import { appVersion } from '../../../platform/index.js'
import { closeIntro, useIntro } from '../store.js'
import styles from '../intro.module.css'

const SECTIONS = [
  {
    title: '修复的已知bug',
    items: [
      {
        icon: <IconWarningOutline16 />,
        title: '老手机（Android 8 / 9 / 10）开不了应用',
        desc: '改前：一打开就停在「Gaia 启动失败」页，只有一行 SyntaxError，业务代码一行都跑不到。改后：编译按 Android 7 自带内核走，并把老内核缺的运行时 API 补齐，没升级过 WebView 的机器也能进。系统仍需 Android 7.0 以上。',
      },
      {
        icon: <IconDownloadOutline16 />,
        title: '打字时先卡住、然后 App 自己退出',
        desc: '改前：1.8.18 起，启动一两分钟后正打字会卡几秒，随后闪退（自动备份把整份快照一次性塞给原生，内存翻几倍）。改后：正文超过 8 MB 就跳过这一次备份，日志里写明原因；历史照旧在本机，不会因为少一次备份丢。',
      },
      {
        icon: <IconEditOutline16 />,
        title: '回复里露出一串公式源码',
        desc: '改前：角色回复里的块级公式被切成几段，屏幕上出现 \\textbf{…}、\\end{array}$$ 这种源码，还多出一行原样的 ---。改后：公式整段不拆，渲染成它该有的样子；实在渲染不出来的公式也不再拿源码当正文显示。',
      },
    ],
  },
]

/** 挂在 app.overlay 上：关闭时不渲染，开启状态由 store 订阅驱动 */
export const IntroOverlay = () => {
  const open = useIntro((state) => state.open)
  return open ? <IntroDialog /> : null
}

/** 更新公告：画中画卡片，点蒙版或「知道了」关闭 */
const IntroDialog = () => (
  <div className={styles.overlay} role="dialog" aria-label="本次更新" onClick={closeIntro}>
    <div className={styles.card} onClick={(event) => event.stopPropagation()}>
      <div className={styles.head}>
        <div className={styles.brand}>
          <span className={styles.mark}>G</span>
          <span className={styles.brandName}>Gaia</span>
          <span className={styles.version}>v{appVersion()}</span>
        </div>
        <div className={styles.title}>本次更新</div>
        <div className={styles.subtitle}>
          这一版不加新功能，专修三个问题：老手机打不开、打字时闪退、回复里露出公式源码。
        </div>
      </div>

      <div className={styles.body}>
        {SECTIONS.map((section) => (
          <div key={section.title} className={styles.section}>
            <div className={styles.sectionTitle}>{section.title}</div>
            <div className={styles.points}>
              {section.items.map((item) => (
                <div key={item.title} className={styles.point}>
                  <span className={styles.pointIcon}>{item.icon}</span>
                  <span className={styles.pointText}>
                    <div className={styles.pointTitle}>{item.title}</div>
                    <div className={styles.pointDesc}>{item.desc}</div>
                  </span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className={styles.footer}>
        <button type="button" className={styles.start} onClick={closeIntro}>
          知道了
        </button>
        <div className={styles.hint}>
          旧版的历史会话可以在 设置 → 数据管理 → 上传历史文件 里导入
        </div>
      </div>
    </div>
  </div>
)
