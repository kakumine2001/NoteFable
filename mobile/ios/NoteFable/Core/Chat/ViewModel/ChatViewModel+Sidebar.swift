extension ChatViewModel: SidebarChatHost {
    var generatingSessionIds: Set<String> { state.generatingSessionIds }
}
