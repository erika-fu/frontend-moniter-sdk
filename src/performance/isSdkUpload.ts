import config from "../config.js";

/**
 * 判断请求是不是打到当前配置的上报地址。
 *
 * Fetch、Axios（XMLHttpRequest）和资源时序都用同一条规则，避免把上报
 * 请求再采集成性能数据。比较时忽略查询参数，因此图片上报的 `?data=`
 * 也会被排除。
 */
export function isSdkUpload(url: string): boolean {
    const reportUrl = config.url;
    if (!reportUrl || !url) {
        return false;
    }

    try {
        const base =
            typeof window !== "undefined" && window.location?.href
                ? window.location.href
                : "http://localhost/";
        const request = new URL(url, base);
        const target = new URL(reportUrl, base);
        return (
            request.origin === target.origin &&
            request.pathname === target.pathname
        );
    } catch {
        return false;
    }
}
