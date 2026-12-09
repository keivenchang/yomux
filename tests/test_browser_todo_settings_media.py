# SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

from PIL import Image
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.by import By
from tests.browser_helpers.browser_layout import WebDriverWait

from tests.browser_helpers.browser_layout import browser  # noqa: F401
from tests.browser_helpers.browser_layout import BROWSER_WAIT_HELPER_SOURCE, load_dockview_runtime_boot_fixture, select_current_value
from tests.isolated_dev_server import isolated_dev_server_factory  # noqa: F401
from tests.helpers.timing_budget import assert_timing


def test_description_preferences_use_independent_model_and_supported_effort(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('description-preferences')
    request.addfinalizer(lambda: browser.get('about:blank'))
    browser.get(server.base_url + '/?layout=left&tabs=left:__prefs__')
    wait = WebDriverWait(browser, 15)
    wait.until(lambda driver: driver.execute_script("return !!document.querySelector('[data-setting-path=\"tabber.codex_model\"]') && !!settingChoiceMetadata('tabber.codex_model')['gpt-6-luna']"))
    initial = browser.execute_script("""
      window.__descriptionOtherModel=initialSetting('yoagent.codex_model');
      window.__descriptionOtherEffort=initialSetting('yoagent.codex_effort');
      return {enabled:document.querySelector('[data-setting-path="tabber.automatic_descriptions"]').checked,
        model:document.querySelector('[data-setting-path="tabber.codex_model"]').value,
        effort:document.querySelector('[data-setting-path="tabber.codex_effort"]:checked').value,
        interval:document.querySelector('[data-setting-path="tabber.description_interval_minutes"]').value};
    """)
    assert initial == {'enabled': True, 'model': 'gpt-6-luna', 'effort': 'low', 'interval': '10'}, initial
    models = browser.execute_script("""
      const select = document.querySelector('[data-setting-path="tabber.codex_model"]');
      const claude = select.querySelector('option[value="claude-sonnet-5-5"]');
      applyAgentAvailabilityPayload({availableAgents: ['codex', 'claude'],
        agentAuth: {codex: {available: true}, claude: {available: false}}});
      const unavailable = claude.disabled;
      applyAgentAvailabilityPayload({agentAuth: {codex: {available: true}, claude: {available: true}}});
      return {unavailable, enabled: !claude.disabled, retired: !!select.querySelector('option[value="gpt-5.6-sol"]')};
    """)
    assert models == {'unavailable': True, 'enabled': True, 'retired': False}, models
    for model in ['gpt-6-astra', 'claude-sonnet-5-5', 'gpt-6-luna']:
        select_current_value(browser, '[data-setting-path="tabber.codex_model"]', model)
        wait.until(lambda driver: driver.execute_script("return initialSetting('tabber.codex_model')===arguments[0]", model))
        state = browser.execute_script("""
          const model=initialSetting('tabber.codex_model'), claude=model.startsWith('claude-');
          return {options:[...document.querySelectorAll('[data-setting-path="tabber.codex_effort"]')].map(node=>node.value),
            expected:claude ? ['low', 'medium', 'high'] : settingChoiceMetadata('tabber.codex_model')[model].effort_options,
            selected:document.querySelector('[data-setting-path="tabber.codex_effort"]:checked')?.value,
            expectedSelected:claude ? 'low' : settingChoiceMetadata('tabber.codex_model')[model].default_effort,
            independent:initialSetting('yoagent.codex_model')===window.__descriptionOtherModel
              && initialSetting('yoagent.codex_effort')===window.__descriptionOtherEffort};
        """)
        assert state['options'] == state['expected'] and state['selected'] == state['expectedSelected'], state
        assert state['independent'], state


def test_unchanged_markdown_reload_refreshes_retained_images(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('reload-markdown-media')
    request.addfinalizer(lambda: browser.get('about:blank'))
    path = server.paths.home_dir / 'images.md'
    image = path.with_name('figure.png')
    Image.new('RGB', (48, 24), 'red').save(image)
    path.write_text('Before ![figure](figure.png "Authored image") after.\n', encoding='utf-8')
    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    opened = browser.execute_async_script("""
      const path=arguments[0], done=arguments[arguments.length-1];
      (async()=>{
        await window.__yomuxTestWaitFor(()=>initialAppShellPainted,{timeoutMs:10000});
        const item=await openFileInEditor(path);setFileEditorViewMode(path,'split',item);
        await window.__yomuxTestWaitFor(()=>panelNodes.get(item)?._pmView?.dom.querySelector('img')?.naturalWidth===48,{timeoutMs:10000});
        const panel=panelNodes.get(item);panel.id='reload-media-test';
        window.__retainedMediaView=panel._pmView;window.__oldMediaURL=panel._pmView.dom.querySelector('img').src;
        return item;
      })().then(done,error=>done({error:String(error.stack||error)}));
    """, str(path))
    assert isinstance(opened, str), opened
    Image.new('RGB', (64, 32), 'blue').save(image)
    browser.find_element(By.CSS_SELECTOR, '#reload-media-test .file-editor-reload-panel').click()
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("""
      const panel=document.getElementById('reload-media-test'), image=panel?._pmView?.dom.querySelector('img');
      return image?.naturalWidth===64 && image.src!==window.__oldMediaURL;
    """))
    assert browser.execute_script("return document.getElementById('reload-media-test')._pmView===window.__retainedMediaView")
    assert browser.execute_script("return window.__retainedMediaView.dom.querySelector('img').title") == 'Authored image'
    browser.execute_script("""
      const image=window.__retainedMediaView.dom.querySelector('img');
      window.__mediaScrollOwner=image.closest('.file-editor-preview-pane-panel') || image;
      window.__previousMediaScrollTrace=previewScrollTraceState.active;
      previewScrollTraceState.active={element:window.__mediaScrollOwner,traceElement:window.__mediaScrollOwner,
        claimed:true,startedAt:Date.now(),ownerDocument:document};
      window.__obsoleteImageFailure=false;
      scheduleMarkdownImageFallbackAfterUserScroll(window.__retainedMediaView.dom,image,()=>{
        window.__obsoleteImageFailure=true;return document.createElement('span');
      });
      const originalFetch=window.fetch;let held=false;
      window.__mediaAborted=false;
      window.fetch=(url,options)=>{
        if(!held && new URL(String(url),location.href).pathname==='/api/fs/raw'){
          held=true;
          options.signal.addEventListener('abort',()=>window.__mediaAborted=true);
          return new Promise(resolve=>window.__releaseOldMedia=()=>resolve(new Response(new Blob([]))));
        }
        return originalFetch(url,options);
      };
    """)
    browser.find_element(By.CSS_SELECTOR, '#reload-media-test .file-editor-reload-panel').click()
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("return !!window.__releaseOldMedia"))
    browser.find_element(By.CSS_SELECTOR, '#reload-media-test .file-editor-reload-panel').click()
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("return window.__mediaAborted && window.__retainedMediaView.dom.querySelector('img')?.naturalWidth===64"))
    browser.execute_script("window.__releaseOldMedia();previewScrollTraceState.active=window.__previousMediaScrollTrace")
    assert browser.execute_script("return !window.__obsoleteImageFailure && !window.__retainedMediaView.dom.querySelector('img')._previewDeferredWorkByKey?.has('markdown-image-failure')")


def test_failed_markdown_image_reload_preserves_authored_title_and_alt(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('reload-failed-markdown-media')
    request.addfinalizer(lambda: browser.get('about:blank'))
    path = server.paths.home_dir / 'failed-images.md'
    image = path.with_name('figure.png')
    image.write_bytes(b'not a decodable image')
    path.write_text('![Authored alternative](figure.png "Authored image")\n', encoding='utf-8')
    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    try:
        failed = browser.execute_async_script("""
          const path=arguments[0],done=arguments[arguments.length-1];
          (async()=>{
            await window.__yomuxTestWaitFor(()=>initialAppShellPainted,{timeoutMs:10000});
            const item=await openFileInEditor(path,null,{viewMode:'edit'}),panel=panelNodes.get(item);
            const preview=panel.querySelector('.file-editor-preview-pane-panel');
            renderMarkdownPreviewInto(preview,fileState.get(path).content,path,{readOnly:true});
            await preview._previewAsync;
            await window.__yomuxTestWaitFor(()=>preview.querySelector('.markdown-image-error'),{timeoutMs:10000});
            openFilePreviewPopout(path,panel);
            const record=filePreviewPopouts.get(path);
            if(record.previewAsync) await record.previewAsync.promise;
            await window.__yomuxTestWaitFor(()=>record.window.document.querySelector('[data-preview-root]'),{timeoutMs:10000});
            const popoutRoot=record.window.document.querySelector('[data-preview-root]');
            renderMarkdownPreviewInto(popoutRoot,fileState.get(path).content,path,{readOnly:true});
            await popoutRoot._previewAsync;
            await window.__yomuxTestWaitFor(()=>popoutRoot.querySelector('.markdown-image-error'),{timeoutMs:10000});
            window.__failedMediaPreview=preview;
            window.__failedMediaPopoutRoot=popoutRoot;
            return {preview:preview.querySelectorAll('.markdown-image-error').length,
              popout:window.__failedMediaPopoutRoot.querySelectorAll('.markdown-image-error').length};
          })().then(done,error=>done({error:String(error.stack||error)}));
        """, str(path))
        assert failed == {'preview': 1, 'popout': 1}, failed
        Image.new('RGB', (64, 32), 'blue').save(image)
        recovered = browser.execute_async_script("""
          const path=arguments[0],done=arguments[arguments.length-1];
          (async()=>{
            // Reload's retained-media owner must recover without reparsing the source snapshot.
            await refreshOpenMarkdownImages(path);
            return [window.__failedMediaPreview,window.__failedMediaPopoutRoot].map(root=>{
              const image=root.querySelector('img.markdown-preview-image');
              return {width:image?.naturalWidth,height:image?.naturalHeight,title:image?.getAttribute('title'),
                alt:image?.getAttribute('alt'),failures:root.querySelectorAll('.markdown-image-error').length};
            });
          })().then(done,error=>done({error:String(error.stack||error)}));
        """, str(path))
        assert recovered == [
            {'width': 64, 'height': 32, 'title': 'Authored image', 'alt': 'Authored alternative', 'failures': 0},
            {'width': 64, 'height': 32, 'title': 'Authored image', 'alt': 'Authored alternative', 'failures': 0},
        ], recovered
    finally:
        browser.execute_script('closeFilePreviewPopout(arguments[0])', str(path))


def test_image_reload_retires_requests_when_popout_closes(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('reload-popout-close')
    request.addfinalizer(lambda: browser.get('about:blank'))
    path = server.paths.home_dir / 'popout.md'
    Image.new('RGB', (48, 24), 'red').save(path.with_name('figure.png'))
    path.write_text('![figure](figure.png)\n', encoding='utf-8')
    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    result = browser.execute_async_script("""
      const path=arguments[0],done=arguments[arguments.length-1];
      (async()=>{
        await window.__yomuxTestWaitFor(()=>initialAppShellPainted,{timeoutMs:10000});
        const item=await openFileInEditor(path);setFileEditorViewMode(path,'split',item);
        await window.__yomuxTestWaitFor(()=>panelNodes.get(item)?._pmView?.dom.querySelector('img')?.naturalWidth===48,{timeoutMs:10000});
        openFilePreviewPopout(path,panelNodes.get(item));
        const popout=filePreviewPopouts.get(path).window;
        await window.__yomuxTestWaitFor(()=>popout.document.querySelector('[data-preview-root] img')?.naturalWidth===48,{timeoutMs:10000});
        const image=popout.document.querySelector('[data-preview-root] img');
        // Retained-editor refresh is covered separately; hold only the popout's local request.
        const retainedImages=[...panelNodes.get(item).querySelectorAll('img.markdown-preview-image')]
          .map(node=>({node,src:node.dataset.originalSrc}));
        for(const {node} of retainedImages) node.dataset.originalSrc='https://example.test/figure.png';
        const oldFetch=window.fetch,oldCreate=URL.createObjectURL;let created=0,aborted=false;
        let release,heldResolve;const held=new Promise(resolve=>heldResolve=resolve);
        const blob=await (await oldFetch('/api/fs/raw?path='+encodeURIComponent(image.dataset.resolvedPath || path.replace('popout.md','figure.png')))).blob();
        URL.createObjectURL=(...args)=>{created++;return oldCreate(...args)};
        window.fetch=(url,options)=>{
          if(new URL(String(url),location.href).pathname==='/api/fs/raw'){
            options.signal.addEventListener('abort',()=>aborted=true);
            heldResolve();return new Promise(resolve=>release=()=>resolve(new Response(blob)));
          }
          return oldFetch(url,options);
        };
        try {
          // The real Reload transaction includes the popout through the shared media owner.
          const refresh=refreshOpenMarkdownImages(path);await held;
          popout.close();
          await window.__yomuxTestWaitFor(()=>popout.closed,{timeoutMs:10000});
          release();
          await window.__yomuxTestWaitFor(()=>aborted || created>0,{timeoutMs:10000});
          return {aborted,created};
        } finally {
          window.fetch=oldFetch;URL.createObjectURL=oldCreate;
          for(const {node,src} of retainedImages) node.dataset.originalSrc=src;
        }
      })().then(done,error=>done({error:String(error.stack||error)}));
    """, str(path))
    assert result == {'aborted': True, 'created': 0}, result


def test_tabber_pins_share_primary_row_and_preserve_hover_order(browser, tmp_path):
    load_dockview_runtime_boot_fixture(browser, tmp_path,
        '?sessions=tabber,zulu,alpha&layout=row@22(side,main)&tabs=side:@side-left,tabber;main:zulu,alpha',
        sessions=['zulu', 'alpha'])
    result = browser.execute_async_script("""
      const done=arguments[0];
      (async()=>{
        await window.__yomuxTestWaitFor(()=>panelNodes.get(tabberItemId)?.querySelector('.file-tree-row'),{timeoutMs:10000});
        setTabberMode('normal');
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        await openFileSurface(tabberItemId);
        await window.__yomuxTestWaitFor(()=>panelNodes.get(tabberItemId)?.querySelector('.changes-groups .file-tree-row'),{timeoutMs:10000});
        setFileExplorerViewSetting('tabber','treeSortMode','az',{refresh:true,publish:false});
        setTabPinned('zulu',true);setTabPinned(prefsItemId,true);
        const panel=panelNodes.get(tabberItemId),groups=panel.querySelector('.changes-groups');
        const rows=()=>[...groups.querySelectorAll('.file-tree-row')].filter(row=>row.dataset.tabberPaneItem).map(row=>row.dataset.tabberPaneItem);
        const initial=rows();renderTabberTree(groups,{preserveDisplayedOrder:true});
        const retained=rows();
        const pins=[...groups.querySelectorAll('.pane-tab-pin-icon')].map(pin=>{
          const primary=pin.closest('.tabber-normal-primary'),row=pin.closest('.file-tree-row');
          return {inside:!!primary,top:pin.getBoundingClientRect().top,primaryTop:primary?.getBoundingClientRect().top,rowHeight:row.getBoundingClientRect().height};
        });
        panel.__tabberPointerInside=true;
        transcriptMetadataState.payload.sessions.third={panes:[],agents:[]};
        transcriptMetadataState.payload.session_order.push('third');
        refreshTabberPanels();
        const hovered=rows();
        setTabPinned('zulu',false);const unpinned=rows();
        return {initial,retained,pins,hovered,unpinned};
      })().then(done,error=>done({error:String(error.stack||error)}));
    """)
    assert 'error' not in result, result
    assert result['initial'] == result['retained'], result
    assert result['initial'][:2] == ['__prefs__', 'zulu'], result
    assert all(pin['inside'] and abs(pin['top'] - pin['primaryTop']) < 8 for pin in result['pins']), result
    assert [item for item in result['hovered'] if item in result['initial']] == result['initial'], result
    assert result['unpinned'][0] == '__prefs__', result


def test_settings_recover_between_browsers_without_rebuilding_editors(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('two-browser-settings')
    request.addfinalizer(lambda: browser.get('about:blank'))
    url = server.base_url + '/?layout=left&tabs=left:__prefs__'
    path = server.paths.home_dir / 'settings-editor.md'
    path.write_text('Paragraph.\n\n' * 100, encoding='utf-8')
    browser.get(url)
    wait = WebDriverWait(browser, 15)
    wait.until(lambda driver: driver.execute_script("return typeof clientEventTransportState!=='undefined' && clientEventTransportState.connected"))
    first = browser.current_window_handle
    browser.switch_to.new_window('tab')
    second = browser.current_window_handle
    browser.get(url)
    wait.until(lambda driver: driver.execute_script("return typeof clientEventTransportState!=='undefined' && clientEventTransportState.connected"))
    browser.execute_script(BROWSER_WAIT_HELPER_SOURCE)
    try:
        opened = browser.execute_async_script("""
          const path=arguments[0],done=arguments[arguments.length-1];
          (async()=>{
            const item=await openFileInEditor(path);setFileEditorViewMode(path,'split',item);
            await window.__yomuxTestWaitFor(()=>panelNodes.get(item)?._pmView && panelNodes.get(item)?._cmView,{timeoutMs:10000});
            const panel=panelNodes.get(item);window.__settingsEditor=panel;
            window.__settingsCM=panel._cmView;window.__settingsPM=panel._pmView;
            panel._cmView.focus();panel._cmView.dispatch({selection:{anchor:4}});
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            panel._cmView.scrollDOM.scrollTop=60;
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            window.__settingsScroll=panel._cmView.scrollDOM.scrollTop;
            window.__settingsLayout=JSON.stringify(layoutSlots);
            window.__settingsText=panel._cmView.state.doc.toString();
            return true;
          })().then(done,error=>done(String(error.stack||error)));
        """, str(path))
        assert opened is True, opened
        browser.execute_script("disposeClientEventTransportLifecycle('settings-test-disconnect')")
        browser.switch_to.window(first)
        result = browser.execute_async_script("saveSettingsPatch({appearance:{active_color:'blue',editor_cursor_style:'block'}}).then(()=>arguments[0](true),error=>arguments[0](String(error)))")
        assert result is True, result
        browser.switch_to.window(second)
        browser.execute_script("syncClientEventDemand({immediate:true})")
        wait.until(lambda driver: driver.execute_script("return initialSetting('appearance.active_color')==='blue' && fileEditorCursorStyle==='block'"))
        for handle in [first, second]:
            browser.switch_to.window(handle)
            browser.execute_script("window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}))")
            browser.execute_cdp_cmd('Page.setWebLifecycleState', {'state': 'frozen'})
        server.restart()
        for handle in [first, second]:
            browser.switch_to.window(handle)
            browser.execute_cdp_cmd('Page.setWebLifecycleState', {'state': 'active'})
            browser.execute_script("window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))")
        browser.switch_to.window(first)
        wait.until(lambda driver: driver.execute_script("return clientEventTransportState.connected"))
        result = browser.execute_async_script("saveSettingsPatch({appearance:{active_color:'orange'}}).then(()=>arguments[0](true),error=>arguments[0](String(error)))")
        assert result is True, result
        browser.switch_to.window(second)
        wait.until(lambda driver: driver.execute_script("return initialSetting('appearance.active_color')==='orange'"))
        preserved = browser.execute_script("""
          const panel=window.__settingsEditor;
          return {cm:panel._cmView===window.__settingsCM,pm:panel._pmView===window.__settingsPM,
            selection:panel._cmView.state.selection.main.anchor,
            scroll:panel._cmView.scrollDOM.scrollTop,expectedScroll:window.__settingsScroll,
            content:panel._cmView.state.doc.toString()===window.__settingsText,
            layout:JSON.stringify(layoutSlots)===window.__settingsLayout};
        """)
        assert preserved['cm'] and preserved['pm'] and preserved['content'] and preserved['layout'], preserved
        assert preserved['selection'] == 4 and preserved['scroll'] == preserved['expectedScroll'], preserved
    finally:
        browser.switch_to.window(second)
        browser.get('about:blank')
        browser.close()
        browser.switch_to.window(first)


def test_viewedit_image_paths_join_filesystem_push_demand(browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('viewedit-image-push-demand')
    request.addfinalizer(lambda: browser.get('about:blank'))
    markdown_path = server.paths.home_dir / 'many-images.md'
    image_dir = server.paths.home_dir / 'many-images'
    image_dir.mkdir()
    references = []
    for index in range(200):
        name = f'figure-{index:03}.png'
        Image.new('RGB', (24, 16), (index % 256, 80, 130)).save(image_dir / name)
        references.append(f'![figure {index}]({image_dir.name}/{name})')
    markdown_path.write_text('\n\n'.join(references) + '\n', encoding='utf-8')
    html_path = server.paths.home_dir / 'image-page.html'
    html_image = server.paths.home_dir / 'html-picture.png'
    svg_sprite = server.paths.home_dir / 'sprite.svg'
    Image.new('RGB', (32, 20), 'green').save(html_image)
    svg_sprite.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="shape" viewBox="0 0 10 10">'
        '<rect width="10" height="10" fill="red"/></symbol></svg>\n', encoding='utf-8')
    html_path.write_text(
        '<img id="html-image" src="html-picture.png"><svg><use id="sprite-use" '
        'href="sprite.svg#shape"></use></svg>\n', encoding='utf-8')

    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    opened = browser.execute_async_script("""
      const done=arguments[arguments.length-1], markdown=arguments[0], html=arguments[1];
      (async()=>{
        await window.__yomuxTestWaitFor(()=>initialAppShellPainted && typeof openFileInEditor==='function',
          {timeoutMs:10000});
        const markdownItem=await openFileInEditor(markdown,null,{viewMode:'split',userInitiated:true});
        await window.__yomuxTestWaitFor(()=>{
          const images=panelNodes.get(markdownItem)?._pmView?.dom.querySelectorAll('img.markdown-preview-image');
          return images?.length===200 && [...images].every(image=>image.naturalWidth===24);
        },{timeoutMs:20000,description:'200-image Markdown ViewEdit decoded'});
        await syncServerWatchRoots({immediate:true,force:true});
        await window.__yomuxTestWaitFor(()=>serverWatchRootsState.registered && !serverWatchRootsState.inFlight,
          {timeoutMs:10000,description:'Markdown image resource watch registration'});
        const markdownDemand=clientServerWatchState();
        const htmlItem=await openFileInEditor(html,null,{viewMode:'preview',userInitiated:true});
        await window.__yomuxTestWaitFor(()=>htmlEditorPreviewFrame(panelNodes.get(htmlItem))?._htmlPreviewDocument
          ?.querySelector('#html-image') && htmlEditorPreviewFrame(panelNodes.get(htmlItem))
          ?._htmlPreviewDocument.querySelector('#sprite-use'),
          {timeoutMs:10000,description:'HTML ViewEdit image resources'});
        const svgPath=html.replace(/[^/]+$/, 'sprite.svg');
        const htmlFrame=htmlEditorPreviewFrame(panelNodes.get(htmlItem));
        await syncServerWatchRoots({immediate:true,force:true});
        await window.__yomuxTestWaitFor(()=>serverWatchRootsState.registered && !serverWatchRootsState.inFlight,
          {timeoutMs:10000,description:'HTML image resource watch registration'});
        const htmlDemand=clientServerWatchState();
        await openFileInEditor(markdown,null,{viewMode:'split',userInitiated:true});
        await syncServerWatchRoots({immediate:true,force:true});
        await window.__yomuxTestWaitFor(()=>serverWatchRootsState.registered && !serverWatchRootsState.inFlight,
          {timeoutMs:10000,description:'Markdown image resource watch restored'});
        window.__imageRefreshPanelId=panelNodes.get(markdownItem).id='image-refresh-target';
        return {markdownFiles:markdownDemand.files,markdownRoots:markdownDemand.roots,
          markdownRootSurfaces:markdownDemand.root_surfaces,
          htmlFiles:htmlDemand.files,htmlRoots:htmlDemand.roots,htmlRootSurfaces:htmlDemand.root_surfaces,
              externalUseHref:htmlFrame._htmlPreviewDocument.querySelector('#sprite-use')?.getAttribute('href')||'',
          expectedUseHref:rawFileUrl(svgPath)+'#shape'};
      })().then(done,error=>done({error:String(error.stack||error)}));
    """, str(markdown_path), str(html_path))
    assert 'error' not in opened, opened
    assert str(markdown_path) in opened['markdownFiles'], opened
    assert str(html_path) in opened['htmlFiles'], opened
    markdown_media_roots = [row for row in opened['markdownRootSurfaces'] if 'preview-media' in row['surfaces']]
    html_media_roots = [row for row in opened['htmlRootSurfaces'] if 'preview-media' in row['surfaces']]
    assert {row['path'] for row in markdown_media_roots} >= {str(image_dir)}, opened
    assert {row['path'] for row in html_media_roots} >= {str(server.paths.home_dir)}, opened
    assert opened['externalUseHref'] == opened['expectedUseHref'], opened

    changed_image = image_dir / 'figure-000.png'
    browser.execute_script("""
      const target=arguments[0],secondTarget=arguments[1],documentPath=arguments[2];
      const panel=document.getElementById(window.__imageRefreshPanelId);
      const view=panel._pmView, image=[...view.dom.querySelectorAll('img.markdown-preview-image')]
        .find(node=>previewAssetPathFromSource(node.dataset.originalSrc, documentPath)===target);
      const secondImage=[...view.dom.querySelectorAll('img.markdown-preview-image')]
        .find(node=>previewAssetPathFromSource(node.dataset.originalSrc, documentPath)===secondTarget);
      if (!image) throw new Error('changed Markdown image node was not found');
      if (!secondImage) throw new Error('second changed Markdown image node was not found');
      const originalFetch=window.fetch, originalSchedule=scheduleVisiblePreviewAssetRefresh;
      const originalRefresh=refreshVisibleFilePreviewAssets;
      const originalLayoutSync=scheduleFileEditorPreviewLayoutSync;
      window.__assetRefreshCalls=0;window.__assetRefreshEvents=[];
      window.__assetRefreshTargets=new Set([target,secondTarget]);window.__assetRefreshFetches={};
      window.__assetRefreshRuns=0;window.__assetRefreshActive=0;
      window.__assetRefreshLayoutSyncCalls=0;
      window.__assetRefreshScrollTrace=[];
      window.__assetRefreshDocumentPath=documentPath;
      window.__assetRefreshView=view;window.__assetRefreshState=view.state;
      window.__assetRefreshSelection={anchor:view.state.selection.anchor,head:view.state.selection.head};
      const preview=panel.querySelector('.file-editor-preview-pane-panel');
      preview?.style.setProperty('overflow-anchor','auto','important');
      if (preview) preview.scrollTop=123;
      const traceScroll=phase=>window.__assetRefreshScrollTrace.push({phase,top:preview?.scrollTop||0,
        inlineAnchor:preview?.style.getPropertyValue('overflow-anchor')||'',
        anchorPriority:preview?.style.getPropertyPriority('overflow-anchor')||'',
        computedAnchor:preview?getComputedStyle(preview).overflowAnchor:'',imageWidth:image.naturalWidth,
        imageHeight:image.naturalHeight,stack:phase.startsWith('scrollTop-set:')?new Error().stack.split('\\n').slice(1,5):[],
        at:performance.now()});
      preview?.addEventListener('scroll',()=>traceScroll('scroll-event'));
      if(preview)new MutationObserver(()=>traceScroll('style-change')).observe(preview,{attributes:true,attributeFilter:['style']});
      if(preview){
        let prototype=preview;
        let scrollDescriptor=null;
        while(prototype&&!scrollDescriptor){
          scrollDescriptor=Object.getOwnPropertyDescriptor(prototype,'scrollTop');
          prototype=Object.getPrototypeOf(prototype);
        }
        Object.defineProperty(preview,'scrollTop',{configurable:true,
          get(){return scrollDescriptor.get.call(this);},
          set(value){traceScroll(`scrollTop-set:${value}`);scrollDescriptor.set.call(this,value);}});
      }
      window.__assetRefreshScroll=preview?.scrollTop||0;
      scheduleVisiblePreviewAssetRefresh=paths=>{
        if(paths.some(path=>window.__assetRefreshTargets.has(path)))window.__assetRefreshEvents.push(performance.now());
        return originalSchedule(paths);
      };
      refreshVisibleFilePreviewAssets=async function(...args){
        window.__assetRefreshRuns++;window.__assetRefreshActive++;
        try{return await Reflect.apply(originalRefresh,this,args);}
        finally{window.__assetRefreshActive--;
          window.__assetRefreshScrollAtFinish=panel.querySelector('.file-editor-preview-pane-panel')?.scrollTop||0;}
      };
      window.fetch=function(input,init){
        const url=new URL(typeof input==='string'?input:input.url,location.href);
        const path=url.searchParams.get('path');
        if(url.pathname==='/api/fs/raw' && window.__assetRefreshTargets.has(path)){
          window.__assetRefreshCalls++;
          window.__assetRefreshFetches[path]=(window.__assetRefreshFetches[path]||0)+1;
          if(!window.__assetRefreshScrollAtRequest)
            window.__assetRefreshScrollAtRequest=panel.querySelector('.file-editor-preview-pane-panel')?.scrollTop||0;
        }
        return Reflect.apply(originalFetch,this,[input,init]);
      };
      scheduleFileEditorPreviewLayoutSync=function(...args){
        window.__assetRefreshLayoutSyncCalls++;
        return Reflect.apply(originalLayoutSync,this,args);
      };
    """, str(changed_image), str(image_dir / 'figure-199.png'), str(markdown_path))
    for color, size in [('blue', 40), ('green', 52), ('purple', 64)]:
        Image.new('RGB', (size, 32), color).save(changed_image)
    Image.new('RGB', (48, 32), 'orange').save(image_dir / 'figure-199.png')
    WebDriverWait(browser, 18).until(lambda driver: driver.execute_script("""
      const panel=document.getElementById(window.__imageRefreshPanelId);
      const images=[...panel._pmView.dom.querySelectorAll('img.markdown-preview-image')];
      const first=images.find(node=>previewAssetPathFromSource(node.dataset.originalSrc, window.__assetRefreshDocumentPath)
        ===[...window.__assetRefreshTargets][0]);
      const second=images.find(node=>previewAssetPathFromSource(node.dataset.originalSrc, window.__assetRefreshDocumentPath)
        ===[...window.__assetRefreshTargets][1]);
      return first?.naturalWidth===64 && second?.naturalWidth===48 && window.__assetRefreshCalls===2
        && window.__assetRefreshEvents.length>0
        && window.__assetRefreshRuns>0 && window.__assetRefreshActive===0;
    """))
    settled_frames = browser.execute_async_script("""
      const done=arguments[arguments.length-1],preview=document.getElementById(window.__imageRefreshPanelId)
        ?.querySelector('.file-editor-preview-pane-panel');
      const first=()=>requestAnimationFrame(()=>{
        const afterFirst=preview?.scrollTop||0;
        requestAnimationFrame(()=>done({afterFirst,afterSecond:preview?.scrollTop||0}));
      });
      first();
    """)
    refreshed = browser.execute_script("""
      const panel=document.getElementById(window.__imageRefreshPanelId),view=panel._pmView;
      const images=[...view.dom.querySelectorAll('img.markdown-preview-image')];
      const targets=[...window.__assetRefreshTargets];
      const image=images.find(node=>previewAssetPathFromSource(node.dataset.originalSrc, window.__assetRefreshDocumentPath)===targets[0]);
      const secondImage=images.find(node=>previewAssetPathFromSource(node.dataset.originalSrc, window.__assetRefreshDocumentPath)===targets[1]);
      const elapsed=performance.now()-window.__assetRefreshEvents.at(-1);
      return {width:image.naturalWidth,secondWidth:secondImage.naturalWidth,requests:window.__assetRefreshCalls,
        fetches:window.__assetRefreshFetches,elapsed,
        refreshRuns:window.__assetRefreshRuns,refreshActive:window.__assetRefreshActive,
        layoutSyncCalls:window.__assetRefreshLayoutSyncCalls,
        scrollAtFinish:window.__assetRefreshScrollAtFinish,
        sameView:view===window.__assetRefreshView,sameState:view.state===window.__assetRefreshState,
        selection:{anchor:view.state.selection.anchor,head:view.state.selection.head},
        previousSelection:window.__assetRefreshSelection,
        scroll:panel.querySelector('.file-editor-preview-pane-panel')?.scrollTop||0,
        scrollTrace:window.__assetRefreshScrollTrace,
        overflowAnchor:panel.querySelector('.file-editor-preview-pane-panel')?.style.getPropertyValue('overflow-anchor')||'',
        overflowAnchorPriority:panel.querySelector('.file-editor-preview-pane-panel')?.style.getPropertyPriority('overflow-anchor')||'',
        previousScroll:window.__assetRefreshScrollAtRequest};
    """)
    print('Markdown image refresh scroll trace:', [
        (row['phase'], row['top'], row['computedAnchor'], row['inlineAnchor'], row['imageWidth'], row['imageHeight'], row['stack'])
        for row in refreshed['scrollTrace']
    ])
    assert refreshed['width'] == 64 and refreshed['secondWidth'] == 48 and refreshed['requests'] == 2, refreshed
    assert refreshed['fetches'] == {str(changed_image): 1, str(image_dir / 'figure-199.png'): 1}, refreshed
    assert 2200 <= refreshed['elapsed'], refreshed
    assert_timing(refreshed['elapsed'] <= 4000, refreshed)
    assert refreshed['sameView'] and refreshed['sameState'] and refreshed['selection'] == refreshed['previousSelection'], refreshed
    assert refreshed['layoutSyncCalls'] == 0, refreshed
    assert refreshed['scrollAtFinish'] == refreshed['previousScroll'], {
        'scrollAtFinish': refreshed['scrollAtFinish'], 'previousScroll': refreshed['previousScroll'],
        'trace': ' | '.join(f"{row['phase']} top={row['top']} anchor={row['computedAnchor']} inline={row['inlineAnchor']} image={row['imageWidth']}x{row['imageHeight']}"
                            for row in refreshed['scrollTrace']),
    }
    assert (refreshed['overflowAnchor'], refreshed['overflowAnchorPriority']) == ('auto', 'important'), refreshed
    assert (settled_frames['afterFirst'] == refreshed['previousScroll']
            and settled_frames['afterSecond'] == refreshed['previousScroll']), {**refreshed, **settled_frames}


def test_html_preview_image_push_refreshes_in_place_and_reconciles_when_visible(
        browser, isolated_dev_server_factory, request):
    server = isolated_dev_server_factory('html-preview-image-push-refresh')
    request.addfinalizer(lambda: browser.get('about:blank'))
    html_path = server.paths.home_dir / 'image-page.html'
    image_path = server.paths.home_dir / 'picture.png'
    sprite_path = server.paths.home_dir / 'sprite.svg'
    Image.new('RGB', (24, 16), 'red').save(image_path)
    sprite_path.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="shape" viewBox="0 0 10 10">'
        '<rect width="10" height="10" fill="red"/></symbol></svg>\n', encoding='utf-8')
    html_path.write_text(
        '<img id="picture" src="picture.png"><svg><use id="sprite" href="sprite.svg#shape"></use></svg>\n',
        encoding='utf-8')

    browser.get(server.base_url + '/?layout=left&tabs=left:__finder__')
    setup = browser.execute_async_script("""
      const path=arguments[0],imagePath=arguments[1],spritePath=arguments[2],done=arguments[arguments.length-1];
      (async()=>{
        await window.__yomuxTestWaitFor(()=>initialAppShellPainted && typeof openFileInEditor==='function',
          {timeoutMs:10000});
        const item=await openFileInEditor(path,null,{viewMode:'preview',userInitiated:true});
        const panel=panelNodes.get(item);
        await window.__yomuxTestWaitFor(()=>{
          const frame=htmlEditorPreviewFrame(panel),doc=frame?._htmlPreviewDocument;
          return doc?.querySelector('#picture')?.naturalWidth===24
            && doc.querySelector('#sprite')?.getAttribute('href')?.endsWith('#shape');
        },{timeoutMs:15000,description:'initial HTML image and external SVG use'});
        const frame=htmlEditorPreviewFrame(panel);
        await syncServerWatchRoots({immediate:true,force:true});
        await window.__yomuxTestWaitFor(()=>serverWatchRootsState.registered && !serverWatchRootsState.inFlight
          && serverWatchRootsState.timer === null && Object.keys(serverWatchRootsState.pendingOptions).length === 0,
          {timeoutMs:10000,description:'HTML preview media roots registered'});
        const doc=frame._htmlPreviewDocument;
        window.__htmlRefreshFrame=frame;window.__htmlRefreshDocument=doc;
        window.__htmlRefreshImage=doc.querySelector('#picture');window.__htmlRefreshUse=doc.querySelector('#sprite');
        window.__htmlRefreshDocumentPath=path;window.__htmlRefreshSpritePath=spritePath;
        window.__htmlRefreshEvents=[];
        clientEventTransportState.source.addEventListener('fs_changed',event=>{
          const parsed=JSON.parse(event.data);
          window.__htmlRefreshEvents.push(parsed.event || parsed);
        });
        return {item,frameId:frame.id,documentReady:doc.readyState,
          imageWidth:window.__htmlRefreshImage.naturalWidth,
          imageUrl:window.__htmlRefreshImage.getAttribute('src'),useHref:window.__htmlRefreshUse.getAttribute('href'),
          expectedUseHref:rawFileUrl(spritePath)+'#shape',imageWatch:clientServerWatchState().root_surfaces};
      })().then(done,error=>done({error:String(error.stack||error)}));
    """, str(html_path), str(image_path), str(sprite_path))
    assert 'error' not in setup, setup
    assert setup['imageWidth'] == 24, setup
    assert setup['useHref'] == setup['expectedUseHref'], setup
    assert any(str(server.paths.home_dir) == root['path'] and 'preview-media' in root['surfaces']
               for root in setup['imageWatch']), setup

    Image.new('RGB', (64, 32), 'blue').save(image_path)
    sprite_path.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="shape" viewBox="0 0 10 10">'
        '<rect width="10" height="10" fill="blue"/></symbol></svg>\n', encoding='utf-8')
    try:
        WebDriverWait(browser, 12).until(lambda driver: driver.execute_script("""
      const imagePath=arguments[0],spritePath=arguments[1],frame=window.__htmlRefreshFrame;
      const image=window.__htmlRefreshImage,use=window.__htmlRefreshUse;
      const events=window.__htmlRefreshEvents.flatMap(event=>event.payload?.paths||[]);
      const href=use?.getAttribute('href')||'';
      return events.includes(imagePath) && events.includes(spritePath) && image?.naturalWidth===64
        && frame._htmlPreviewDocument===window.__htmlRefreshDocument
        && frame._htmlPreviewDocument.querySelector('#picture')===image
        && frame._htmlPreviewDocument.querySelector('#sprite')===use
        && href.endsWith('#shape') && new URL(href,location.href).searchParams.has('_yomux_refresh');
        """, str(image_path), str(sprite_path)))
    except TimeoutException as error:
        snapshot = browser.execute_script("""
          const frame=window.__htmlRefreshFrame,use=window.__htmlRefreshUse,image=window.__htmlRefreshImage;
          const imageUrl=image?.getAttribute('src')||'';
          const useHref=use?.getAttribute('href')||'';
          const doc=frame?._htmlPreviewDocument;
          const useHrefBeforeDirectApply=useHref;
          const directApplyResult=htmlPreviewRefreshAssetPath(doc,window.__htmlRefreshDocumentPath,
            window.__htmlRefreshSpritePath);
          const useHrefAfterDirectApply=use?.getAttribute('href')||'';
          return {visibilityState:document.visibilityState,events:window.__htmlRefreshEvents,
            changedPaths:window.__htmlRefreshEvents.flatMap(event=>event.payload?.paths||[]),
            previewAssetPaths:visibleFileEditorPreviewAssetWatchFiles(),
            image:{width:image?.naturalWidth,complete:image?.complete,src:imageUrl,
              resolved:new URL(imageUrl,location.href).href},
            useHref,useNodeCount:doc?.querySelectorAll('use[href]').length||0,
            resolvedUseAssetPath:previewAssetPathFromSource(useHref,window.__htmlRefreshDocumentPath),
            directRefreshedUseHref:htmlPreviewRefreshResourceUrl(useHref,window.__htmlRefreshDocumentPath,
              window.__htmlRefreshSpritePath),
            directApplyResult,useHrefBeforeDirectApply,useHrefAfterDirectApply,
            sameDocument:frame?._htmlPreviewDocument===window.__htmlRefreshDocument,
            sameImage:frame?._htmlPreviewDocument?.querySelector('#picture')===image,
            sameUse:frame?._htmlPreviewDocument?.querySelector('#sprite')===use};
        """)
        raise AssertionError(f'HTML preview push refresh did not converge: {snapshot}') from error
    pushed = browser.execute_script("""
      const frame=window.__htmlRefreshFrame,href=window.__htmlRefreshUse.getAttribute('href');
      return {sameDocument:frame._htmlPreviewDocument===window.__htmlRefreshDocument,
        sameImage:frame._htmlPreviewDocument.querySelector('#picture')===window.__htmlRefreshImage,
        sameUse:frame._htmlPreviewDocument.querySelector('#sprite')===window.__htmlRefreshUse,
        width:window.__htmlRefreshImage.naturalWidth,href,events:window.__htmlRefreshEvents};
    """)
    assert pushed['sameDocument'] and pushed['sameImage'] and pushed['sameUse'], pushed
    assert pushed['width'] == 64 and pushed['href'].endswith('#shape'), pushed
    assert '_yomux_refresh=' in pushed['href'], pushed

    browser.execute_script("""
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
      document.dispatchEvent(new Event('visibilitychange'));
    """)
    hidden = browser.execute_async_script("""
      const done=arguments[arguments.length-1];
      (async()=>{
        await syncServerWatchRoots({immediate:true,force:true});
        await window.__yomuxTestWaitFor(()=>serverWatchRootsState.registered && !serverWatchRootsState.inFlight,
          {timeoutMs:10000,description:'hidden page watch demand retired'});
        return clientServerWatchState();
      })().then(done,error=>done({error:String(error.stack||error)}));
    """)
    assert 'error' not in hidden, hidden
    assert hidden['files'] == [] and hidden['roots'] == [], hidden
    Image.new('RGB', (80, 40), 'green').save(image_path)
    browser.execute_script("""
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
      document.dispatchEvent(new Event('visibilitychange'));
    """)
    WebDriverWait(browser, 10).until(lambda driver: driver.execute_script("""
      const frame=window.__htmlRefreshFrame,image=window.__htmlRefreshImage,use=window.__htmlRefreshUse;
      return image?.naturalWidth===80 && frame._htmlPreviewDocument===window.__htmlRefreshDocument
        && frame._htmlPreviewDocument.querySelector('#picture')===image
        && frame._htmlPreviewDocument.querySelector('#sprite')===use
        && use.getAttribute('href').endsWith('#shape');
    """))
    shown = browser.execute_script("""
      const use=window.__htmlRefreshUse,href=use.getAttribute('href');
      return {sameDocument:window.__htmlRefreshFrame._htmlPreviewDocument===window.__htmlRefreshDocument,
        sameImage:window.__htmlRefreshDocument.querySelector('#picture')===window.__htmlRefreshImage,
        sameUse:window.__htmlRefreshDocument.querySelector('#sprite')===use,
        width:window.__htmlRefreshImage.naturalWidth,href,hasCacheBust:new URL(href,location.href).searchParams.has('_yomux_refresh')};
    """)
    assert shown['sameDocument'] and shown['sameImage'] and shown['sameUse'], shown
    assert shown['width'] == 80 and shown['href'].endswith('#shape') and shown['hasCacheBust'], shown
