import SwiftUI

/// The conversation's three-dot menu. Each row uses the same data as the sheet it opens.
struct SessionActivityMenu: View {
    @ObservedObject var store: DuduStore
    @ObservedObject var tasks: TasksModel
    let session: SessionSummary
    let computerID: String
    let dismiss: () -> Void
    let open: (SessionActivityPanel) -> Void

    @StateObject private var team = SessionActivityModel()
    @StateObject private var jobs = SessionActivityModel()

    private var connected: Bool { store.status == .connected }
    private var subagentCount: Int { team.subagents?.count ?? 0 }
    private var jobCount: Int { jobs.jobs.count }
    private var taskCount: Int {
        return tasks.tasks.filter { $0.belongs(toSession: session.id) }.count
    }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture(perform: dismiss)
                .accessibilityHidden(true)

            panel
                .padding(.top, DuduLayout.toolbarHeight + 10)
                .padding(.trailing, DuduLayout.toolbarHorizontalPadding)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, dismiss)
        .task(id: "\(store.status)/\(store.connectionRevision)") { await read(.team, model: team) }
        .task(id: "\(store.status)/\(store.connectionRevision)") { await read(.jobs, model: jobs) }
        .task(id: store.status) { await tasks.refresh(using: store) }
    }

    private var panel: some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return VStack(spacing: 0) {
            row(.team, icon: .team, count: subagentCount, running: team.subagents?.contains(where: \.isRunning) == true)
            divider
            row(.jobs, icon: .plugins, count: jobCount, running: jobs.jobs.contains(where: \.isLive))
            divider
            row(.tasks, icon: .schedule, count: taskCount)
        }
        .padding(.vertical, 8)
        .frame(minWidth: 218)
        .fixedSize(horizontal: true, vertical: false)
        .background(.white, in: shape)
        .overlay(shape.strokeBorder(DuduStyle.line, lineWidth: 0.65).allowsHitTesting(false))
        .clipShape(shape)
        .shadow(color: .black.opacity(0.15), radius: 14, y: 6)
    }

    private var divider: some View {
        Rectangle().fill(DuduStyle.line).frame(height: 0.5).padding(.horizontal, 14)
            .accessibilityHidden(true)
    }

    private func row(_ panel: SessionActivityPanel, icon: DuduGlyph, count: Int, running: Bool = false) -> some View {
        let number = count.formatted(.number.locale(L10n.locale))
        let accessibilityValue = [number, running ? L10n.text("运行中") : ""].filter { !$0.isEmpty }.joined(separator: " · ")
        return Button {
            dismiss()
            open(panel)
        } label: {
            HStack(spacing: 0) {
                Group {
                    if running { AgentWorkingRing() }
                    else { DuduIcon(icon, size: 20) }
                }
                .frame(width: 20, height: 20)
                .padding(.trailing, 14)
                Text(panel.title).font(.system(size: 17)).lineLimit(1)
                Spacer(minLength: 12)
                Text(verbatim: number)
                    .font(.system(size: 13))
                    .monospacedDigit()
                    .foregroundStyle(DuduStyle.scopeInk)
                    .frame(minWidth: 20, alignment: .trailing)
            }
            .foregroundStyle(DuduStyle.ink)
            .padding(.leading, 22)
            .padding(.trailing, 23)
            .frame(minHeight: 46)
            .contentShape(Rectangle())
        }
        .buttonStyle(DuduQuietPressStyle())
        .accessibilityLabel(panel.title)
        .accessibilityValue(accessibilityValue)
    }

    private func read(_ panel: SessionActivityPanel, model: SessionActivityModel) async {
        guard connected else { return }
        await model.read(SessionActivityRequest(panel: panel, computerID: computerID, session: session), jobID: nil, using: store)
    }
}
