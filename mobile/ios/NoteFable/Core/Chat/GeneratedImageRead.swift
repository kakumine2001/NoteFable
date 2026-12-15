extension GeneratedImageDto {
    /// Retry only this app's attachment route. Keep inline bytes and unrelated URLs intact.
    func readSource(attempt: Int, baseURL: String) -> Self {
        guard attempt > 0, !dataUrl.hasPrefix("data:") else { return self }
        let path = "/api/attachments/\(id)/image"
        guard dataUrl == path || dataUrl == baseURL + path else { return self }
        var result = self
        result.dataUrl += "?retry=\(attempt)"
        if attempt >= 2 { result.dataUrl += "&direct=1" }
        return result
    }
}
