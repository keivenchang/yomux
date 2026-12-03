# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait


def login_owner(driver, server):
    driver.get(server.base_url + '/login')
    form = WebDriverWait(driver, 15).until(lambda browser: browser.find_element(By.CSS_SELECTOR, 'form[action="/login"]'))
    form.find_element(By.NAME, 'username').send_keys('keivenc')
    form.find_element(By.NAME, 'password').send_keys('random-password')
    form.find_element(By.CSS_SELECTOR, 'button[type="submit"]').click()

def _share_json(driver, url, body=None, method=None):
    return driver.execute_async_script("""
      const [url,body,method,done]=arguments;
      const options=body===null ? {method:method || 'GET'} : {method:method || 'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};
      fetch(url,options).then(async response=>done({status:response.status,body:await response.json()}),error=>done({error:String(error)}));
    """, url, body, method)


def _button(driver, scope, text):
    return driver.execute_script("""
      const [scope, text] = arguments;
      return [...document.querySelectorAll(scope + ' button')].find(button =>
        button.innerText.trim() === text && button.getClientRects().length &&
        getComputedStyle(button).visibility === 'visible'
      ) || false;
    """, scope, text)


def _workspace_mode(driver, mode):
    # Reach the requested saved mode by changing only the surface whose state differs.
    # Click only a control the user could click: visible, enabled, and on top at its center.
    target = {'edit': (True, False), 'preview': (False, True), 'split': (True, True)}[mode]
    def next_control(browser):
        return browser.execute_script("""
          const [mode, target] = arguments;
          const panel = [...document.querySelectorAll('.file-editor-panel')].find(node =>
            node.querySelector('[data-editor-mode="edit"]')?.getClientRects().length &&
            node.querySelector('[data-editor-mode="preview"]')?.getClientRects().length);
          if (!panel) return false;
          const current = fileEditorPanelMode(panel);
          if (current === mode) return 'done';
          const currentState = {edit: ['edit', 'split', 'diff'].includes(current), preview: ['preview', 'split'].includes(current)};
          const surface = current === 'diff' ? (target[0] ? 'edit' : 'preview') :
            (target[0] && !currentState.edit ? 'edit' :
              target[1] && !currentState.preview ? 'preview' :
                !target[0] && currentState.edit ? 'edit' : 'preview');
          const button = panel.querySelector(`[data-editor-mode="${surface}"]`);
          if (!button || button.disabled || !button.getClientRects().length || getComputedStyle(button).visibility !== 'visible') return false;
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          if (hit !== button && !button.contains(hit)) return false;
          // The toolbar reflows while a reopened tab settles; a click aimed at a box that is still
          // moving lands on its neighbor. Require the same box on two consecutive polls.
          const key = [surface, box.left, box.top, box.width, box.height].join(',');
          const settled = button.__workspaceModeBox === key;
          button.__workspaceModeBox = key;
          return settled ? button : false;
        """, mode, target)

    wait = WebDriverWait(driver, 10)
    for _ in range(2):
        control = wait.until(next_control)
        if control == 'done':
            return
        before = driver.execute_script("""
          const panel = [...document.querySelectorAll('.file-editor-panel')].find(node =>
            node.querySelector('[data-editor-mode="edit"]')?.getClientRects().length &&
            node.querySelector('[data-editor-mode="preview"]')?.getClientRects().length);
          return panel && fileEditorPanelMode(panel);
        """)
        control.click()
        wait.until(lambda browser: browser.execute_script("""
          const panel = [...document.querySelectorAll('.file-editor-panel')].find(node =>
            node.querySelector('[data-editor-mode="edit"]')?.getClientRects().length &&
            node.querySelector('[data-editor-mode="preview"]')?.getClientRects().length);
          return panel && fileEditorPanelMode(panel) !== arguments[0];
        """, before))
    wait.until(lambda browser: browser.execute_script("""
      const panel = [...document.querySelectorAll('.file-editor-panel')].find(node =>
        node.querySelector('[data-editor-mode="edit"]')?.getClientRects().length &&
        node.querySelector('[data-editor-mode="preview"]')?.getClientRects().length);
      return panel && fileEditorPanelMode(panel) === arguments[0];
    """, mode))
