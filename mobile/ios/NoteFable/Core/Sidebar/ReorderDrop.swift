import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

// 列表拖动排序里找目标的规则（Android ui/ReorderDrag.kt；网页 reorder-row-button.tsx）。手势和画线在界面层。

/// 拖动时手指下的目标：某一行的前 / 后，或某个容器（项目；nil = 无项目）。
enum DropTarget: Equatable, Sendable {
    case row(id: String, after: Bool)
    case into(containerId: String?)
}

/// 拖动项目行时的内部 id 前缀与投放类别（与聊天/页面共用同一个 ReorderDragController 时区分两者）。
let PROJECT_DRAG_PREFIX = "project:"
let PROJECT_DRAG_TAG = "project"

func projectDragId(_ projectId: String) -> String {
    PROJECT_DRAG_PREFIX + projectId
}

func projectIdFromDrag(_ dragId: String) -> String? {
    guard dragId.hasPrefix(PROJECT_DRAG_PREFIX) else { return nil }
    return String(dragId.dropFirst(PROJECT_DRAG_PREFIX.count))
}

/// 手指下的投放区在 [zones] 里的键（同一个容器可以有几个投放区，只高亮手指下的那个）。
func dropZoneAt(_ point: CGPoint, _ zones: [String: CGRect]) -> String? {
    zones.keys.sorted().first { zones[$0]?.contains(point) == true }
}

/// 投放区优先，其次是别的行（按手指在行的上半 / 下半决定前 / 后）。
/// [zones] 的键是容器 id；空白键（""、" "）都表示无项目，[zoneContainers] 里登记的键按登记的容器。
/// 手指下的投放区 / 行登记了 [zoneAccepts] / [rowAccepts] 而且和 [tag] 不同时不是目标（别的类型的分区不能放，网页 canDropIn）。
/// 拖动项目（`tag == PROJECT_DRAG_TAG`）时只允许放在其他项目行的前 / 后，跳过所有容器投放区及非项目行。
func dropTargetAt(
    _ point: CGPoint, dragging: String, zones: [String: CGRect], rows: [String: CGRect],
    zoneContainers: [String: String?] = [:], zoneAccepts: [String: String] = [:], rowAccepts: [String: String] = [:], tag: String? = nil
) -> DropTarget? {
    if tag != PROJECT_DRAG_TAG, let zone = dropZoneAt(point, zones) {
        if let accepts = zoneAccepts[zone], accepts != tag { return nil }
        if let container = zoneContainers[zone] { return .into(containerId: container) }
        return .into(containerId: ApiText.isBlank(zone) ? nil : zone)
    }
    guard let row = rows.keys.sorted().first(where: { $0 != dragging && rows[$0]?.contains(point) == true }),
          let rect = rows[row] else { return nil }
    if let accepts = rowAccepts[row] {
        if accepts != tag { return nil }
    } else if tag == PROJECT_DRAG_TAG {
        return nil
    }
    return .row(id: row, after: point.y > rect.midY)
}

/// 自动滚动：手指在列表上下边 30 以内移动时每次移动滚 12（网页 updateTarget；手指不动就不滚）。返回这次要滚的量。
func reorderScrollDelta(pointerY: Double, listTop: Double, listBottom: Double, edge: Double = 30, step: Double = 12) -> Double {
    if pointerY < listTop + edge { return -step }
    if pointerY > listBottom - edge { return step }
    return 0
}

extension SidebarViewModel {
    /// 松手时按目标执行（Android ChatDrawerBody 的 onDrop）：项目行 → 项目排序；聊天行 → 聊天排序；容器 → 移进去并取消置顶。
    func drop(_ id: String, on target: DropTarget?) {
        if let projectId = projectIdFromDrag(id) {
            if case .row(let rawTarget, let after) = target, let targetProjectId = projectIdFromDrag(rawTarget) {
                reorderProject(ReorderMove(id: projectId, targetId: targetProjectId, after: after))
            }
            return
        }
        switch target {
        case .row(let targetId, let after): reorder(ReorderMove(id: id, targetId: targetId, after: after))
        case .into(let containerId): dropIntoProject(id, containerId)
        case nil: break
        }
    }
}
