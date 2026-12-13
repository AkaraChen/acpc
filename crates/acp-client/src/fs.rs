use std::io::ErrorKind;

use agent_client_protocol::v1::schema as acp;

/// Serve `fs/read_text_file`: UTF-8 read with optional 1-based `line` and `limit`.
pub(crate) async fn handle_read_text_file(
    request: acp::ReadTextFileRequest,
) -> Result<acp::ReadTextFileResponse, agent_client_protocol::Error> {
    if !request.path.is_absolute() {
        return Err(agent_client_protocol::Error::invalid_params().data("path must be absolute"));
    }
    if request.line == Some(0) {
        return Err(
            agent_client_protocol::Error::invalid_params().data("line is 1-based and must be >= 1")
        );
    }

    let content = match tokio::fs::read_to_string(&request.path).await {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let err: agent_client_protocol::Error =
                acp::Error::resource_not_found(Some(request.path.display().to_string())).into();
            return Err(err);
        }
        Err(err) => return Err(agent_client_protocol::Error::into_internal_error(err)),
    };

    let sliced = slice_lines(&content, request.line, request.limit);
    Ok(acp::ReadTextFileResponse::new(sliced))
}

/// Serve `fs/write_text_file`: create missing parent directories and write UTF-8 text.
pub(crate) async fn handle_write_text_file(
    request: acp::WriteTextFileRequest,
) -> Result<acp::WriteTextFileResponse, agent_client_protocol::Error> {
    if !request.path.is_absolute() {
        return Err(agent_client_protocol::Error::invalid_params().data("path must be absolute"));
    }
    if let Some(parent) = request.path.parent().filter(|p| !p.as_os_str().is_empty()) {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(agent_client_protocol::Error::into_internal_error)?;
    }
    tokio::fs::write(&request.path, request.content.as_bytes())
        .await
        .map_err(agent_client_protocol::Error::into_internal_error)?;
    Ok(acp::WriteTextFileResponse::new())
}

fn slice_lines(text: &str, line: Option<u32>, limit: Option<u32>) -> String {
    if line.is_none() && limit.is_none() {
        return text.to_string();
    }
    let skip = usize::try_from(line.unwrap_or(1).saturating_sub(1)).unwrap_or(usize::MAX);
    let lines = text.split_inclusive('\n').skip(skip);
    match limit {
        Some(limit) => lines
            .take(usize::try_from(limit).unwrap_or(usize::MAX))
            .collect(),
        None => lines.collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn slice_lines_supports_one_based_line_and_limit() {
        let text = "one\ntwo\nthree\nfour";
        assert_eq!(slice_lines(text, None, None), text);
        assert_eq!(slice_lines(text, Some(2), Some(2)), "two\nthree\n");
        assert_eq!(slice_lines(text, Some(3), None), "three\nfour");
        assert_eq!(slice_lines(text, Some(10), None), "");
        assert_eq!(slice_lines(text, Some(1), Some(0)), "");
    }

    #[tokio::test]
    async fn read_and_write_handle_missing_parents_and_errors() {
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("nested/dir/sample.txt");

        let write_req =
            acp::WriteTextFileRequest::new("sess-1", file.clone(), "alpha\nbeta\ngamma\ndelta\n");
        handle_write_text_file(write_req)
            .await
            .expect("write succeeds");

        let read_req = acp::ReadTextFileRequest::new("sess-1", file.clone())
            .line(2)
            .limit(2);
        let read_resp = handle_read_text_file(read_req)
            .await
            .expect("read succeeds");
        assert_eq!(read_resp.content, "beta\ngamma\n");

        let zero_line =
            handle_read_text_file(acp::ReadTextFileRequest::new("sess-1", file).line(0))
                .await
                .expect_err("line 0 rejected");
        assert_eq!(
            zero_line.code,
            agent_client_protocol::ErrorCode::INVALID_PARAMS
        );

        let missing = handle_read_text_file(acp::ReadTextFileRequest::new(
            "sess-1",
            dir.path().join("nope.txt"),
        ))
        .await
        .expect_err("missing file returns resource_not_found");
        assert_eq!(
            missing.code,
            agent_client_protocol::ErrorCode::RESOURCE_NOT_FOUND
        );

        let rel = handle_write_text_file(acp::WriteTextFileRequest::new(
            "sess-1",
            "relative.txt",
            "hi",
        ))
        .await
        .expect_err("relative path rejected");
        assert_eq!(rel.code, agent_client_protocol::ErrorCode::INVALID_PARAMS);
    }
}
